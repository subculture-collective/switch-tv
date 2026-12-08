// Package emote serves channel emotes: images a streamer uploads, each with a
// code that chat shows as the image. The images are kept in an S3 bucket (R2 in
// production) and their codes in Postgres. See control/README.md.
package emote

import (
	"bytes"
	"context"
	"crypto/sha256"
	"embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	_ "image/gif" // registers the GIF decoder for image.DecodeConfig
	_ "image/png" // and PNG
	"io"
	"io/fs"
	"log"
	"math"
	"mime"
	"net/http"
	"regexp"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/jackc/pgx/v5/stdlib"
	"github.com/pressly/goose/v3"
	"github.com/pressly/goose/v3/database"
	"github.com/pressly/goose/v3/lock"
	_ "golang.org/x/image/webp" // and WebP

	"github.com/subculture-collective/zaal/control/auth"
	"github.com/subculture-collective/zaal/control/internal/ratelimit"
	"github.com/subculture-collective/zaal/control/internal/s3"
)

const (
	// MaxBytes is the largest image, MaxSide its largest width or height, and
	// MaxPerChannel how many emotes a channel may have.
	MaxBytes      = 256 << 10
	MaxSide       = 512
	MaxPerChannel = 50
	// Prefix starts every image's key in the bucket.
	Prefix = "emotes/"
	// imageCache is how long browsers and proxies keep an image. A changed image
	// gets a new file name, so a stored one never changes.
	imageCache = "public, max-age=31536000, immutable"
)

var (
	codePattern    = regexp.MustCompile(`^[A-Za-z0-9]{2,25}$`)
	channelPattern = regexp.MustCompile(`^[a-z0-9_]{3,25}$`)
	filePattern    = regexp.MustCompile(`^[A-Za-z0-9]{2,25}-[0-9a-f]{16}\.(png|gif|webp)$`)
	// formats are the image formats taken, by the name image.DecodeConfig
	// reports, with their media type and file extension.
	formats = map[string]struct{ contentType, ext string }{
		"png":  {"image/png", "png"},
		"gif":  {"image/gif", "gif"},
		"webp": {"image/webp", "webp"},
	}
)

//go:embed migrations/*.sql
var migrations embed.FS

// Migrate brings the emote table up to date. It has its own version table and
// refers to the account tables, so it runs after auth.Migrate.
func Migrate(ctx context.Context, pool *pgxpool.Pool) error {
	files, err := fs.Sub(migrations, "migrations")
	if err != nil {
		return err
	}
	locker, err := lock.NewPostgresSessionLocker()
	if err != nil {
		return err
	}
	store, err := database.NewStore(database.DialectPostgres, "emote_db_version")
	if err != nil {
		return err
	}
	db := stdlib.OpenDBFromPool(pool)
	defer func() { _ = db.Close() }()
	provider, err := goose.NewProvider("", db, files, goose.WithStore(store), goose.WithSessionLocker(locker))
	if err != nil {
		return err
	}
	if _, err := provider.Up(ctx); err != nil {
		return fmt.Errorf("migrate emote: %w", err)
	}
	return nil
}

// Store is the bucket the images are kept in; *s3.Store is one.
type Store interface {
	Get(ctx context.Context, key string, header http.Header) (*http.Response, error)
	Put(ctx context.Context, key string, body []byte, contentType string) error
	Delete(ctx context.Context, key string) error
}

// Handler serves the emote endpoints.
type Handler struct {
	db *pgxpool.Pool
	// store is nil when no bucket is configured: uploads and images answer 503.
	store Store
	// user returns the user signed in on the request, or nil.
	user  func(*http.Request) (*auth.User, error)
	limit *ratelimit.Limiter
	now   func() time.Time
}

// New serves the emotes kept in db and store. store may be nil.
func New(db *pgxpool.Pool, store Store, user func(*http.Request) (*auth.User, error)) *Handler {
	return &Handler{
		db:    db,
		store: store,
		user:  user,
		// Ten uploads or deletions at once, then one every 6 s, per user.
		limit: ratelimit.New(6*time.Second, 10),
		now:   time.Now,
	}
}

// NewS3 is New with the bucket at endpoint.
func NewS3(db *pgxpool.Pool, endpoint, bucket, region, keyID, secret string, user func(*http.Request) (*auth.User, error)) (*Handler, error) {
	store, err := s3.New(endpoint, bucket, region, keyID, secret)
	if err != nil {
		return nil, err
	}
	return New(db, store, user), nil
}

// Routes adds the endpoints to mux.
func (h *Handler) Routes(mux *http.ServeMux) {
	// They change state, so they refuse requests from other sites, as control/auth does.
	protect := http.NewCrossOriginProtection()
	mux.HandleFunc("GET /api/channels/{channel}/emotes", h.list)
	mux.Handle("POST /api/channels/{channel}/emotes", protect.Handler(http.HandlerFunc(h.upload)))
	mux.Handle("DELETE /api/channels/{channel}/emotes/{code}", protect.Handler(http.HandlerFunc(h.remove)))
	mux.HandleFunc("GET /api/emotes/{channel}/{file}", h.image)
}

// Emote is one emote as the API shows it.
type Emote struct {
	Code   string `json:"code"`
	URL    string `json:"url"`
	Width  int    `json:"width"`
	Height int    `json:"height"`
}

func imageURL(channel, file string) string { return "/api/emotes/" + channel + "/" + file }

type httpError struct {
	status  int
	message string
}

func (e *httpError) Error() string { return e.message }

func (h *Handler) fail(w http.ResponseWriter, err error) {
	if e, ok := errors.AsType[*httpError](err); ok {
		writeJSON(w, e.status, map[string]string{"error": e.message})
		return
	}
	log.Printf("emote: %v", err)
	writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "something went wrong; try again"})
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-cache")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

var errNoChannel = &httpError{http.StatusNotFound, "no such channel"}

// channel returns the ID of the account whose channel is name: a streamer or
// admin whose display name is name in lower case.
func (h *Handler) channel(ctx context.Context, name string) (string, error) {
	if !channelPattern.MatchString(name) {
		return "", errNoChannel
	}
	var id string
	err := h.db.QueryRow(ctx,
		"SELECT id FROM users WHERE lower(name) = $1 AND role IN ('streamer', 'admin')", name).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", errNoChannel
	}
	return id, err
}

func (h *Handler) list(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("channel")
	id, err := h.channel(r.Context(), name)
	if err != nil {
		h.fail(w, err)
		return
	}
	rows, err := h.db.Query(r.Context(),
		"SELECT code, file, width, height FROM emotes WHERE user_id = $1 ORDER BY created_at, code", id)
	if err != nil {
		h.fail(w, err)
		return
	}
	emotes, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (Emote, error) {
		var e Emote
		var file string
		err := row.Scan(&e.Code, &file, &e.Width, &e.Height)
		e.URL = imageURL(name, file)
		return e, err
	})
	if err != nil {
		h.fail(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"emotes": emotes})
}

// editor checks that the signed-in user may change the channel's emotes: its
// streamer, or an admin. It returns the user and the channel's account ID.
func (h *Handler) editor(r *http.Request) (*auth.User, string, error) {
	u, err := h.user(r)
	if err != nil {
		return nil, "", err
	}
	if u == nil {
		return nil, "", &httpError{http.StatusUnauthorized, "sign in first"}
	}
	if h.store == nil {
		return nil, "", &httpError{http.StatusServiceUnavailable, "emotes are not configured"}
	}
	id, err := h.channel(r.Context(), r.PathValue("channel"))
	if err != nil {
		return nil, "", err
	}
	if u.ID != id && u.Role != auth.Admin {
		return nil, "", &httpError{http.StatusForbidden, "only the channel's streamer or an admin may change its emotes"}
	}
	if ok, wait := h.limit.Allow(u.ID, h.now()); !ok {
		return nil, "", &httpError{http.StatusTooManyRequests, fmt.Sprintf("too many changes; wait %d s", int(math.Ceil(wait.Seconds())))}
	}
	return u, id, nil
}

type uploadRequest struct {
	Code string `json:"code"`
	// Image is the file, base64-encoded.
	Image []byte `json:"image"`
}

// checked is an image that passed checkImage.
type checked struct {
	contentType, ext string
	width, height    int
}

// checkImage decides from its bytes alone whether data is an image an emote may
// have: PNG, GIF or WebP, of at most MaxBytes and MaxSide by MaxSide pixels.
func checkImage(data []byte) (checked, error) {
	if len(data) == 0 {
		return checked{}, &httpError{http.StatusBadRequest, "image: choose an image file"}
	}
	if len(data) > MaxBytes {
		return checked{}, &httpError{http.StatusRequestEntityTooLarge, fmt.Sprintf("image: at most %d KB", MaxBytes>>10)}
	}
	cfg, format, err := image.DecodeConfig(bytes.NewReader(data))
	f, ok := formats[format]
	if err != nil || !ok {
		return checked{}, &httpError{http.StatusUnsupportedMediaType, "image: need a PNG, GIF or WebP image"}
	}
	if cfg.Width < 1 || cfg.Height < 1 || cfg.Width > MaxSide || cfg.Height > MaxSide {
		return checked{}, &httpError{http.StatusBadRequest, fmt.Sprintf("image: at most %d by %d pixels; this is %d by %d", MaxSide, MaxSide, cfg.Width, cfg.Height)}
	}
	return checked{f.contentType, f.ext, cfg.Width, cfg.Height}, nil
}

// checkCode decides whether code may name an emote.
func checkCode(code string) error {
	if !codePattern.MatchString(code) {
		return &httpError{http.StatusBadRequest, "code: 2 to 25 letters and digits"}
	}
	return nil
}

func (h *Handler) upload(w http.ResponseWriter, r *http.Request) {
	u, id, err := h.editor(r)
	if err != nil {
		h.fail(w, err)
		return
	}
	if mediaType, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type")); mediaType != "application/json" {
		h.fail(w, &httpError{http.StatusUnsupportedMediaType, "send application/json"})
		return
	}
	var req uploadRequest
	// Base64 adds a third; the rest is room for the code.
	body := http.MaxBytesReader(w, r.Body, MaxBytes*4/3+1024)
	if err := json.NewDecoder(body).Decode(&req); err != nil {
		if _, ok := errors.AsType[*http.MaxBytesError](err); ok {
			h.fail(w, &httpError{http.StatusRequestEntityTooLarge, fmt.Sprintf("image: at most %d KB", MaxBytes>>10)})
		} else {
			h.fail(w, &httpError{http.StatusBadRequest, "invalid JSON body"})
		}
		return
	}
	if err := checkCode(req.Code); err != nil {
		h.fail(w, err)
		return
	}
	img, err := checkImage(req.Image)
	if err != nil {
		h.fail(w, err)
		return
	}
	channel := r.PathValue("channel")
	emote, err := h.save(r.Context(), id, channel, req.Code, req.Image, img)
	if err != nil {
		h.fail(w, err)
		return
	}
	log.Printf("emote: user %s added %s to channel %s", u.ID, req.Code, channel)
	writeJSON(w, http.StatusCreated, emote)
}

// save stores the image and its row. Uploads to one channel take turns, so the
// count and the code check hold until the row is in.
func (h *Handler) save(ctx context.Context, id, channel, code string, data []byte, img checked) (*Emote, error) {
	tx, err := h.db.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if _, err := tx.Exec(ctx, "SELECT pg_advisory_xact_lock(hashtextextended('emotes:' || $1, 0))", id); err != nil {
		return nil, err
	}
	var count int
	var taken bool
	if err := tx.QueryRow(ctx,
		"SELECT count(*), coalesce(bool_or(lower(code) = lower($2)), false) FROM emotes WHERE user_id = $1",
		id, code).Scan(&count, &taken); err != nil {
		return nil, err
	}
	if taken {
		return nil, &httpError{http.StatusConflict, "code: the channel already has an emote called " + code}
	}
	if count >= MaxPerChannel {
		return nil, &httpError{http.StatusConflict, fmt.Sprintf("a channel has at most %d emotes; delete one first", MaxPerChannel)}
	}
	sum := sha256.Sum256(data)
	file := code + "-" + hex.EncodeToString(sum[:8]) + "." + img.ext
	key := Prefix + channel + "/" + file
	if err := h.store.Put(ctx, key, data, img.contentType); err != nil {
		return nil, err
	}
	_, err = tx.Exec(ctx,
		"INSERT INTO emotes (user_id, code, file, content_type, width, height) VALUES ($1, $2, $3, $4, $5, $6)",
		id, code, file, img.contentType, img.width, img.height)
	if err == nil {
		err = tx.Commit(ctx)
	}
	if err != nil {
		if pgErr, ok := errors.AsType[*pgconn.PgError](err); ok && pgErr.Code == "23505" {
			err = &httpError{http.StatusConflict, "code: the channel already has an emote called " + code}
		}
		h.deleteObject(key)
		return nil, err
	}
	return &Emote{Code: code, URL: imageURL(channel, file), Width: img.width, Height: img.height}, nil
}

func (h *Handler) remove(w http.ResponseWriter, r *http.Request) {
	u, id, err := h.editor(r)
	if err != nil {
		h.fail(w, err)
		return
	}
	code := r.PathValue("code")
	var file string
	err = h.db.QueryRow(r.Context(), "DELETE FROM emotes WHERE user_id = $1 AND code = $2 RETURNING file", id, code).Scan(&file)
	if errors.Is(err, pgx.ErrNoRows) {
		h.fail(w, &httpError{http.StatusNotFound, "no such emote"})
		return
	}
	if err != nil {
		h.fail(w, err)
		return
	}
	channel := r.PathValue("channel")
	h.deleteObject(Prefix + channel + "/" + file)
	log.Printf("emote: user %s deleted %s from channel %s", u.ID, code, channel)
	w.WriteHeader(http.StatusNoContent)
}

// deleteObject removes an image whose row is gone. A failure leaves the object
// unreachable, since images are served only while their row exists, so it is
// logged and not reported.
func (h *Handler) deleteObject(key string) {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if err := h.store.Delete(ctx, key); err != nil {
		log.Printf("emote: %v", err)
	}
}

// image serves an emote's image while the emote exists, with the media type
// found when it was uploaded.
func (h *Handler) image(w http.ResponseWriter, r *http.Request) {
	channel, file := r.PathValue("channel"), r.PathValue("file")
	if !channelPattern.MatchString(channel) || !filePattern.MatchString(file) {
		h.fail(w, &httpError{http.StatusNotFound, "no such emote"})
		return
	}
	if h.store == nil {
		h.fail(w, &httpError{http.StatusServiceUnavailable, "emotes are not configured"})
		return
	}
	var contentType string
	err := h.db.QueryRow(r.Context(),
		"SELECT e.content_type FROM emotes e JOIN users u ON u.id = e.user_id WHERE lower(u.name) = $1 AND e.file = $2",
		channel, file).Scan(&contentType)
	if errors.Is(err, pgx.ErrNoRows) {
		h.fail(w, &httpError{http.StatusNotFound, "no such emote"})
		return
	}
	if err != nil {
		h.fail(w, err)
		return
	}
	resp, err := h.store.Get(r.Context(), Prefix+channel+"/"+file, nil)
	if errors.Is(err, s3.ErrNotFound) {
		h.fail(w, &httpError{http.StatusNotFound, "no such emote"})
		return
	}
	if err != nil {
		h.fail(w, err)
		return
	}
	defer resp.Body.Close()
	header := w.Header()
	header.Set("Content-Type", contentType)
	header.Set("Cache-Control", imageCache)
	header.Set("X-Content-Type-Options", "nosniff")
	// Opened on its own, the image can run nothing.
	header.Set("Content-Security-Policy", "default-src 'none'; sandbox")
	if resp.ContentLength >= 0 {
		header.Set("Content-Length", strconv.FormatInt(resp.ContentLength, 10))
	}
	w.WriteHeader(http.StatusOK)
	_, _ = io.Copy(w, io.LimitReader(resp.Body, MaxBytes))
}
