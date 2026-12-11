// Command controld runs the control plane's API for accounts and the directory
// of live channels, and on a second address the internal API that the ingest
// gateway calls.
//
//	controld                    serve
//	controld set-role EMAIL ROLE  give an account a role, such as the first admin
//	controld disable-two-factor EMAIL  turn off two-factor for an account that lost its codes
//	controld qoe-report [-since 1h] [-every 10m] ...  print what players measured
//
// Configuration is read from the environment; see control/README.md.
package main

import (
	"cmp"
	"context"
	"encoding/hex"
	"fmt"
	"log"
	"net/http"
	"os"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/subculture-collective/zaal/control/auth"
	"github.com/subculture-collective/zaal/control/channel"
	"github.com/subculture-collective/zaal/control/directory"
	"github.com/subculture-collective/zaal/control/emote"
	"github.com/subculture-collective/zaal/control/follow"
	"github.com/subculture-collective/zaal/control/internal/metrics"
	"github.com/subculture-collective/zaal/control/preview"
	"github.com/subculture-collective/zaal/control/qoe"
	"github.com/subculture-collective/zaal/control/report"
	"github.com/subculture-collective/zaal/control/session"
	"github.com/subculture-collective/zaal/control/vod"
)

func main() {
	ctx := context.Background()
	databaseURL := os.Getenv("DATABASE_URL")
	if databaseURL == "" {
		log.Fatal("set DATABASE_URL")
	}
	db, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		log.Fatalf("database: %v", err)
	}
	defer db.Close()
	migrateCtx, cancel := context.WithTimeout(ctx, time.Minute)
	// Postgres may still be starting, as in a fresh deployment.
	for db.Ping(migrateCtx) != nil && migrateCtx.Err() == nil {
		time.Sleep(time.Second)
	}
	err = auth.Migrate(migrateCtx, db)
	if err == nil {
		err = qoe.Migrate(migrateCtx, db)
	}
	if err == nil {
		err = vod.Migrate(migrateCtx, db)
	}
	if err == nil {
		err = emote.Migrate(migrateCtx, db)
	}
	if err == nil {
		err = channel.Migrate(migrateCtx, db)
	}
	if err == nil {
		err = report.Migrate(migrateCtx, db)
	}
	if err == nil {
		err = follow.Migrate(migrateCtx, db)
	}
	cancel()
	if err != nil {
		log.Fatal(err)
	}

	if len(os.Args) > 1 {
		switch {
		case len(os.Args) == 4 && os.Args[1] == "set-role":
			err = auth.SetRole(ctx, db, os.Args[2], auth.Role(os.Args[3]))
		case len(os.Args) == 3 && os.Args[1] == "disable-two-factor":
			err = auth.DisableTwoFactor(ctx, db, os.Args[2])
		case os.Args[1] == "qoe-report":
			err = qoeReport(ctx, db, os.Args[2:])
		default:
			log.Fatal("usage: controld [set-role EMAIL ROLE | disable-two-factor EMAIL | qoe-report -h]")
		}
		if err != nil {
			log.Fatal(err)
		}
		return
	}

	cfg, err := config()
	if err != nil {
		log.Fatal(err)
	}
	service, err := auth.New(db, cfg)
	if err != nil {
		log.Fatal(err)
	}
	retention, err := qoeRetention()
	if err != nil {
		log.Fatal(err)
	}
	qoeStore := qoe.NewDB(db)
	recordings, err := vodHandler(service.ClientIP)
	if err != nil {
		log.Fatal(err)
	}
	recordings.WithStats(db)
	clips := vod.NewClips(recordings, db, func(r *http.Request) (string, error) {
		u, err := service.SessionUser(r)
		if u == nil {
			return "", err
		}
		return u.ID, nil
	})
	go func() {
		for range time.Tick(time.Hour) {
			if err := service.PruneExpired(ctx); err != nil {
				log.Print(err)
			}
			if _, err := qoeStore.Prune(ctx, time.Now().Add(-retention)); err != nil {
				log.Printf("qoe: prune: %v", err)
			}
			if err := clips.Sweep(ctx, 1000); err != nil {
				log.Printf("vod: sweep clips: %v", err)
			}
		}
	}()
	metrics.Serve(os.Getenv("METRICS_ADDR"))

	internalAddr := cmp.Or(os.Getenv("INTERNAL_ADDR"), "127.0.0.1:4485")
	internal := &http.Server{Addr: internalAddr, Handler: service.InternalHandler(), ReadHeaderTimeout: 5 * time.Second}
	go func() { log.Fatal(internal.ListenAndServe()) }()

	live, err := newDirectory(service, db)
	if err != nil {
		log.Fatal(err)
	}
	channels := live.Handler()
	public := http.NewServeMux()
	public.Handle("/", service.Handler())
	public.Handle("/api/directory", channels)
	public.Handle("/api/directory/", channels)
	public.Handle("GET /api/categories", channels)
	public.Handle("GET /api/search", channels)
	sessions, err := sessionHandler()
	if err != nil {
		log.Fatal(err)
	}
	public.Handle("GET /api/session", sessions)
	public.Handle("POST /api/qoe", qoe.New(service.ClientIP, qoeStore))
	recordings.Routes(public)
	clips.Routes(public)
	emotes, err := emoteHandler(db, service.SessionUser)
	if err != nil {
		log.Fatal(err)
	}
	emotes.Routes(public)
	channel.New(db, service.SessionUser).Routes(public)
	report.New(db, service.SessionUser).Routes(public)
	follow.New(db, service.SessionUser, live.Live).Routes(public)
	preview.New(service.SessionUser).Routes(public)

	addr := cmp.Or(os.Getenv("CONTROL_ADDR"), "127.0.0.1:4484")
	server := &http.Server{Addr: addr, Handler: public, ReadHeaderTimeout: 5 * time.Second}
	log.Printf("control plane on %s for %s; internal API on %s", addr, cfg.PublicURL, internalAddr)
	log.Fatal(server.ListenAndServe())
}

// newDirectory serves the live channels the relay announces and their viewers.
func newDirectory(service *auth.Service, db *pgxpool.Pool) (*directory.Directory, error) {
	// Its own variable: this URL may hold a token for every channel, which must
	// never be the relay URL that viewers are given.
	relay, err := directory.NewRelay(cmp.Or(os.Getenv("DIRECTORY_RELAY_URL"), "http://127.0.0.1:4480"))
	if err != nil {
		return nil, fmt.Errorf("DIRECTORY_RELAY_URL: %w", err)
	}
	cfg := directory.Config{
		Announced:    relay.Announced,
		ChannelNames: service.ChannelNames,
		Streams: func(ctx context.Context, broadcasts []string) (map[string]channel.Stream, error) {
			return channel.Streams(ctx, db, broadcasts)
		},
		ClientIP: service.ClientIP,
		DB:       db,
	}
	if every := os.Getenv("VIEWER_HEARTBEAT"); every != "" {
		d, err := time.ParseDuration(every)
		if err != nil || d < time.Second {
			return nil, fmt.Errorf("VIEWER_HEARTBEAT %q: need a duration of 1s or more", every)
		}
		cfg.Heartbeat = d
	}
	return directory.New(cfg), nil
}

// sessionHandler serves viewers' relay tokens. Without RELAY_SIGNING_KEY it
// answers 503, for a relay that needs no tokens.
func sessionHandler() (*session.Handler, error) {
	h := &session.Handler{Config: session.Config{
		RelayURL: cmp.Or(os.Getenv("RELAY_URL"), "http://127.0.0.1:4480"),
		TTL:      5 * time.Minute,
		HLSURL:   os.Getenv("HLS_URL"),
	}}
	if ttl := os.Getenv("RELAY_TOKEN_TTL"); ttl != "" {
		d, err := time.ParseDuration(ttl)
		if err != nil || d <= 0 || d > session.MaxTTL {
			return nil, fmt.Errorf("RELAY_TOKEN_TTL %q: need a duration up to %v", ttl, session.MaxTTL)
		}
		h.Config.TTL = d
	}
	if path := os.Getenv("RELAY_SIGNING_KEY"); path != "" {
		signer, err := session.LoadSigner(path)
		if err != nil {
			return nil, fmt.Errorf("RELAY_SIGNING_KEY: %w", err)
		}
		h.Signer = signer
	}
	return h, nil
}

// vodHandler serves past broadcasts from the bucket the recorder writes to,
// with the recorder's variables (services/recorder/README.md). Without
// RECORD_S3_ENDPOINT it answers 503.
func vodHandler(clientIP func(*http.Request) string) (*vod.Handler, error) {
	endpoint := os.Getenv("RECORD_S3_ENDPOINT")
	if endpoint == "" {
		return vod.New(nil, "", clientIP), nil
	}
	h, err := vod.NewS3(endpoint, os.Getenv("RECORD_S3_BUCKET"), cmp.Or(os.Getenv("RECORD_S3_REGION"), "auto"),
		os.Getenv("AWS_ACCESS_KEY_ID"), os.Getenv("AWS_SECRET_ACCESS_KEY"), os.Getenv("RECORD_PREFIX"), clientIP)
	if err != nil {
		return nil, fmt.Errorf("RECORD_S3_*: %w", err)
	}
	return h, nil
}

// emoteHandler serves channel emotes, whose images are kept in the bucket at
// EMOTE_S3_ENDPOINT. Without it, uploads and images answer 503.
func emoteHandler(db *pgxpool.Pool, user func(*http.Request) (*auth.User, error)) (*emote.Handler, error) {
	endpoint := os.Getenv("EMOTE_S3_ENDPOINT")
	if endpoint == "" {
		return emote.New(db, nil, user), nil
	}
	h, err := emote.NewS3(db, endpoint, os.Getenv("EMOTE_S3_BUCKET"), cmp.Or(os.Getenv("EMOTE_S3_REGION"), "auto"),
		os.Getenv("EMOTE_S3_ACCESS_KEY_ID"), os.Getenv("EMOTE_S3_SECRET_ACCESS_KEY"), user)
	if err != nil {
		return nil, fmt.Errorf("EMOTE_S3_*: %w", err)
	}
	return h, nil
}

// qoeRetention is how long player QoE events are kept: QOE_RETENTION, 14 days
// by default.
func qoeRetention() (time.Duration, error) {
	value := os.Getenv("QOE_RETENTION")
	if value == "" {
		return 14 * 24 * time.Hour, nil
	}
	d, err := time.ParseDuration(value)
	if err != nil || d < time.Hour {
		return 0, fmt.Errorf("QOE_RETENTION %q: need a duration of 1h or more, such as 336h", value)
	}
	return d, nil
}

func config() (auth.Config, error) {
	cfg := auth.Config{
		PublicURL:       cmp.Or(os.Getenv("PUBLIC_URL"), "http://localhost:5180"),
		ChatTokenSecret: []byte(os.Getenv("CHAT_TOKEN_SECRET")),
		Stage: auth.StageConfig{
			URL:           os.Getenv("LIVEKIT_URL"),
			APIKey:        os.Getenv("LIVEKIT_API_KEY"),
			APISecret:     []byte(os.Getenv("LIVEKIT_API_SECRET")),
			FrontRowSeats: auth.DefaultFrontRowSeats,
		},
	}
	if seats := os.Getenv("STAGE_FRONT_ROW_SEATS"); seats != "" {
		n, err := strconv.Atoi(seats)
		if err != nil || n < 0 {
			return cfg, fmt.Errorf("STAGE_FRONT_ROW_SEATS %q: need 0 or more", seats)
		}
		cfg.Stage.FrontRowSeats = n
	}
	if ttl := os.Getenv("SESSION_TTL"); ttl != "" {
		d, err := time.ParseDuration(ttl)
		if err != nil || d <= 0 {
			return cfg, fmt.Errorf("SESSION_TTL %q: need a duration such as 336h", ttl)
		}
		cfg.SessionTTL = d
	}
	if key := os.Getenv("TWO_FACTOR_KEY"); key != "" {
		b, err := hex.DecodeString(key)
		if err != nil || len(b) != auth.TwoFactorKeyBytes {
			// The value is a secret, so it is not repeated in the error.
			return cfg, fmt.Errorf("TWO_FACTOR_KEY: need %d bytes as hex (%d characters)", auth.TwoFactorKeyBytes, 2*auth.TwoFactorKeyBytes)
		}
		cfg.TwoFactorKey = b
	}
	if trust := os.Getenv("TRUST_PROXY"); trust != "" {
		b, err := strconv.ParseBool(trust)
		if err != nil {
			return cfg, fmt.Errorf("TRUST_PROXY %q: need true or false", trust)
		}
		cfg.TrustProxy = b
	}
	switch key, dir := os.Getenv("BREVO_API_KEY"), os.Getenv("MAIL_DIR"); {
	case key != "":
		cfg.Mailer = &auth.Brevo{
			BaseURL:  cmp.Or(os.Getenv("BREVO_BASE_URL"), "https://api.brevo.com/v3"),
			APIKey:   key,
			From:     cmp.Or(os.Getenv("MAIL_FROM"), "info@subcult.tv"),
			FromName: cmp.Or(os.Getenv("MAIL_FROM_NAME"), "switch-tv"),
		}
	case dir != "":
		cfg.Mailer = &auth.DirMailer{Dir: dir}
	default:
		return cfg, fmt.Errorf("set BREVO_API_KEY to send email, or MAIL_DIR to write it to files")
	}
	return cfg, nil
}
