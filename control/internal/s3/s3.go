// Package s3 is the little of the S3 API that controld uses: it reads
// recordings (get one object or its headers, list the folders under a prefix)
// and writes channel emotes (put and delete one object), path-style, signed with
// AWS Signature Version 4. Cloudflare R2 and Garage both take it, as for the
// recorder (services/recorder/src/s3.rs).
package s3

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"time"
)

// ErrNotFound is returned for an object that is not there.
var ErrNotFound = errors.New("not found")

// Store is one bucket.
type Store struct {
	// Endpoint is such as https://<account>.r2.cloudflarestorage.com, without the bucket.
	endpoint *url.URL
	bucket   string
	region   string
	keyID    string
	secret   string
	client   *http.Client
	now      func() time.Time
}

// New checks the endpoint and returns a store for the bucket.
func New(endpoint, bucket, region, keyID, secret string) (*Store, error) {
	u, err := url.Parse(strings.TrimRight(endpoint, "/"))
	if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Host == "" || u.Path != "" || u.RawQuery != "" {
		return nil, fmt.Errorf("want an http(s)://host[:port] endpoint, got %q", endpoint)
	}
	if bucket == "" || keyID == "" || secret == "" {
		return nil, errors.New("need a bucket, an access key ID and a secret access key")
	}
	return &Store{
		endpoint: u,
		bucket:   bucket,
		region:   region,
		keyID:    keyID,
		secret:   secret,
		client:   &http.Client{Timeout: 30 * time.Second},
		now:      time.Now,
	}, nil
}

// Get starts a GET of the object. header may carry Range. The caller closes
// the body of the response, whose status is 200 or 206.
func (s *Store) Get(ctx context.Context, key string, header http.Header) (*http.Response, error) {
	resp, err := s.do(ctx, http.MethodGet, "/"+s.bucket+"/"+key, nil, header, nil)
	if err != nil {
		return nil, err
	}
	switch resp.StatusCode {
	case http.StatusOK, http.StatusPartialContent:
		return resp, nil
	case http.StatusNotFound:
		resp.Body.Close()
		return nil, ErrNotFound
	default:
		defer resp.Body.Close()
		// S3 errors are XML with a code and a message, and carry no secrets.
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 1024))
		return nil, fmt.Errorf("GET %s: %s %s", key, resp.Status, strings.TrimSpace(string(body)))
	}
}

// Head returns the object's headers, which carry its x-amz-meta-* values.
func (s *Store) Head(ctx context.Context, key string) (http.Header, error) {
	resp, err := s.do(ctx, http.MethodHead, "/"+s.bucket+"/"+key, nil, nil, nil)
	if err != nil {
		return nil, err
	}
	resp.Body.Close()
	switch resp.StatusCode {
	case http.StatusOK:
		return resp.Header, nil
	case http.StatusNotFound:
		return nil, ErrNotFound
	default:
		return nil, fmt.Errorf("HEAD %s: %s", key, resp.Status)
	}
}

// ReadAll returns the whole object, of at most limit bytes.
func (s *Store) ReadAll(ctx context.Context, key string, limit int64) ([]byte, http.Header, error) {
	resp, err := s.Get(ctx, key, nil)
	if err != nil {
		return nil, nil, err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
	if err != nil {
		return nil, nil, fmt.Errorf("GET %s: %w", key, err)
	}
	if int64(len(body)) > limit {
		return nil, nil, fmt.Errorf("GET %s: larger than %d bytes", key, limit)
	}
	return body, resp.Header, nil
}

// Folders lists the names directly under prefix that hold objects, such as
// "b" and "c" for "a/b/x" and "a/c/y" under "a/", sorted.
func (s *Store) Folders(ctx context.Context, prefix string) ([]string, error) {
	var names []string
	token := ""
	for {
		query := url.Values{"list-type": {"2"}, "delimiter": {"/"}, "prefix": {prefix}}
		if token != "" {
			query.Set("continuation-token", token)
		}
		resp, err := s.do(ctx, http.MethodGet, "/"+s.bucket, query, nil, nil)
		if err != nil {
			return nil, err
		}
		body, err := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
		resp.Body.Close()
		if err != nil {
			return nil, fmt.Errorf("list %s: %w", prefix, err)
		}
		if resp.StatusCode != http.StatusOK {
			return nil, fmt.Errorf("list %s: %s %s", prefix, resp.Status, strings.TrimSpace(string(body[:min(len(body), 1024)])))
		}
		var page struct {
			CommonPrefixes []struct {
				Prefix string
			}
			IsTruncated           bool
			NextContinuationToken string
		}
		if err := xml.Unmarshal(body, &page); err != nil {
			return nil, fmt.Errorf("list %s: %w", prefix, err)
		}
		for _, p := range page.CommonPrefixes {
			if name := strings.TrimSuffix(strings.TrimPrefix(p.Prefix, prefix), "/"); name != "" {
				names = append(names, name)
			}
		}
		if !page.IsTruncated || page.NextContinuationToken == "" {
			break
		}
		token = page.NextContinuationToken
	}
	slices.Sort(names)
	return names, nil
}

// Put stores body as the object, with this Content-Type.
func (s *Store) Put(ctx context.Context, key string, body []byte, contentType string) error {
	resp, err := s.do(ctx, http.MethodPut, "/"+s.bucket+"/"+key, nil, http.Header{"Content-Type": {contentType}}, body)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		reply, _ := io.ReadAll(io.LimitReader(resp.Body, 1024))
		return fmt.Errorf("PUT %s: %s %s", key, resp.Status, strings.TrimSpace(string(reply)))
	}
	return nil
}

// Delete removes the object. Deleting one that is not there succeeds.
func (s *Store) Delete(ctx context.Context, key string) error {
	resp, err := s.do(ctx, http.MethodDelete, "/"+s.bucket+"/"+key, nil, nil, nil)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	switch resp.StatusCode {
	case http.StatusOK, http.StatusNoContent, http.StatusNotFound:
		return nil
	default:
		reply, _ := io.ReadAll(io.LimitReader(resp.Body, 1024))
		return fmt.Errorf("DELETE %s: %s %s", key, resp.Status, strings.TrimSpace(string(reply)))
	}
}

func (s *Store) do(ctx context.Context, method, path string, query url.Values, header http.Header, body []byte) (*http.Response, error) {
	u := *s.endpoint
	u.Path = path
	u.RawPath = encodePath(path)
	u.RawQuery = encodeQuery(query)
	var reader io.Reader
	if body != nil {
		reader = bytes.NewReader(body)
	}
	req, err := http.NewRequestWithContext(ctx, method, u.String(), reader)
	if err != nil {
		return nil, err
	}
	for name, values := range header {
		req.Header[name] = values
	}
	sign(req, body, s.region, s.keyID, s.secret, s.now())
	resp, err := s.client.Do(req)
	if err != nil {
		// The URL holds no secret: the signature is in a header.
		return nil, err
	}
	return resp, nil
}

// sign adds the date, payload hash and Authorization headers. It signs Host,
// Range and the x-amz-* headers, and the SHA-256 of body.
func sign(req *http.Request, body []byte, region, keyID, secret string, now time.Time) {
	stamp := now.UTC().Format("20060102T150405Z")
	date := stamp[:8]
	payload := sha256.Sum256(body)
	payloadHash := hex.EncodeToString(payload[:])
	req.Header.Set("X-Amz-Content-Sha256", payloadHash)
	req.Header.Set("X-Amz-Date", stamp)

	signed := map[string]string{"host": req.URL.Host}
	for name, values := range req.Header {
		lower := strings.ToLower(name)
		if lower == "range" || strings.HasPrefix(lower, "x-amz-") {
			signed[lower] = strings.TrimSpace(strings.Join(values, ","))
		}
	}
	names := make([]string, 0, len(signed))
	for name := range signed {
		names = append(names, name)
	}
	slices.Sort(names)
	var canonicalHeaders strings.Builder
	for _, name := range names {
		canonicalHeaders.WriteString(name + ":" + signed[name] + "\n")
	}
	signedNames := strings.Join(names, ";")
	canonical := strings.Join([]string{
		req.Method,
		encodePath(req.URL.Path),
		encodeQuery(req.URL.Query()),
		canonicalHeaders.String(),
		signedNames,
		payloadHash,
	}, "\n")
	scope := date + "/" + region + "/s3/aws4_request"
	digest := sha256.Sum256([]byte(canonical))
	toSign := "AWS4-HMAC-SHA256\n" + stamp + "\n" + scope + "\n" + hex.EncodeToString(digest[:])
	key := []byte("AWS4" + secret)
	for _, part := range []string{date, region, "s3", "aws4_request"} {
		key = mac(key, part)
	}
	signature := hex.EncodeToString(mac(key, toSign))
	req.Header.Set("Authorization", "AWS4-HMAC-SHA256 Credential="+keyID+"/"+scope+
		", SignedHeaders="+signedNames+", Signature="+signature)
}

func mac(key []byte, data string) []byte {
	h := hmac.New(sha256.New, key)
	h.Write([]byte(data))
	return h.Sum(nil)
}

// encodePath URI-encodes everything but unreserved characters and slashes.
func encodePath(path string) string {
	var b strings.Builder
	for _, c := range []byte(path) {
		if unreserved(c) || c == '/' {
			b.WriteByte(c)
		} else {
			fmt.Fprintf(&b, "%%%02X", c)
		}
	}
	return b.String()
}

// encodeQuery writes the query sorted by name, each part URI-encoded, as
// both the request and its signature need it.
func encodeQuery(query url.Values) string {
	names := make([]string, 0, len(query))
	for name := range query {
		names = append(names, name)
	}
	slices.Sort(names)
	var parts []string
	for _, name := range names {
		values := slices.Sorted(slices.Values(query[name]))
		for _, value := range values {
			parts = append(parts, encodeComponent(name)+"="+encodeComponent(value))
		}
	}
	return strings.Join(parts, "&")
}

func encodeComponent(s string) string {
	var b strings.Builder
	for _, c := range []byte(s) {
		if unreserved(c) {
			b.WriteByte(c)
		} else {
			fmt.Fprintf(&b, "%%%02X", c)
		}
	}
	return b.String()
}

func unreserved(c byte) bool {
	return 'A' <= c && c <= 'Z' || 'a' <= c && c <= 'z' || '0' <= c && c <= '9' ||
		c == '-' || c == '_' || c == '.' || c == '~'
}
