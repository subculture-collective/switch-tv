package s3

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"
)

// The "GET Object" and "GET Bucket (List Objects)" examples of AWS's S3
// Signature Version 4 documentation, as the recorder's tests use the first.
func TestSignsAWSExamples(t *testing.T) {
	const prefix = "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, "
	at := time.Date(2013, 5, 24, 0, 0, 0, 0, time.UTC)
	for _, tc := range []struct {
		url, rangeHeader, want string
	}{
		{
			url:         "https://examplebucket.s3.amazonaws.com/test.txt",
			rangeHeader: "bytes=0-9",
			want: "SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, " +
				"Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41",
		},
		{
			url: "https://examplebucket.s3.amazonaws.com/?max-keys=2&prefix=J",
			want: "SignedHeaders=host;x-amz-content-sha256;x-amz-date, " +
				"Signature=34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7",
		},
	} {
		req, err := http.NewRequest(http.MethodGet, tc.url, nil)
		if err != nil {
			t.Fatal(err)
		}
		if tc.rangeHeader != "" {
			req.Header.Set("Range", tc.rangeHeader)
		}
		sign(req, nil, "us-east-1", "AKIAIOSFODNN7EXAMPLE", "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", at)
		if got := req.Header.Get("Authorization"); got != prefix+tc.want {
			t.Errorf("%s: Authorization = %q, want %q", tc.url, got, prefix+tc.want)
		}
	}
}

func TestEncodes(t *testing.T) {
	if got := encodePath("/b/a b/c+d.m4s"); got != "/b/a%20b/c%2Bd.m4s" {
		t.Errorf("encodePath = %q", got)
	}
	q := map[string][]string{"prefix": {"a.hang/"}, "list-type": {"2"}, "delimiter": {"/"}}
	if got := encodeQuery(q); got != "delimiter=%2F&list-type=2&prefix=a.hang%2F" {
		t.Errorf("encodeQuery = %q", got)
	}
}

func TestRefusesBadEndpoints(t *testing.T) {
	for _, endpoint := range []string{"https://x.example/bucket", "ftp://x.example", "x.example", "https://x.example?a=b"} {
		if _, err := New(endpoint, "b", "auto", "k", "s"); err == nil {
			t.Errorf("New(%q) took it", endpoint)
		}
	}
	s, err := New("http://127.0.0.1:4850/", "b", "auto", "k", "s")
	if err != nil || !strings.HasSuffix(s.endpoint.String(), ":4850") {
		t.Errorf("New = %v, %v", s, err)
	}
}

func TestPutsAndDeletes(t *testing.T) {
	type seen struct{ method, path, contentType, payload, body string }
	var got []seen
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		got = append(got, seen{r.Method, r.URL.Path, r.Header.Get("Content-Type"), r.Header.Get("X-Amz-Content-Sha256"), string(body)})
		if r.Method == http.MethodDelete {
			w.WriteHeader(http.StatusNoContent)
		}
	}))
	defer server.Close()
	s, err := New(server.URL, "b", "auto", "k", "s")
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Put(context.Background(), "emotes/a/x.png", []byte("png"), "image/png"); err != nil {
		t.Fatal(err)
	}
	if err := s.Delete(context.Background(), "emotes/a/x.png"); err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256([]byte("png"))
	want := []seen{
		{"PUT", "/b/emotes/a/x.png", "image/png", hex.EncodeToString(sum[:]), "png"},
		{"DELETE", "/b/emotes/a/x.png", "", "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", ""},
	}
	if !slices.Equal(got, want) {
		t.Errorf("requests = %+v, want %+v", got, want)
	}
}
