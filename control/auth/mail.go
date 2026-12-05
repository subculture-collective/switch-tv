package auth

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"html"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// Message is one email. Its text holds sign-in links, so nothing may log it.
type Message struct {
	To      string `json:"to"`
	Subject string `json:"subject"`
	Text    string `json:"text"`
}

// Mailer sends email.
type Mailer interface {
	Send(ctx context.Context, msg Message) error
}

// Brevo sends email through Brevo's transactional email API.
type Brevo struct {
	// BaseURL is the API root, https://api.brevo.com/v3 unless testing.
	BaseURL string
	// APIKey is a Brevo API key. It is sent only in the api-key header.
	APIKey string
	// From is a sender address verified in the Brevo account.
	From     string
	FromName string
	Client   *http.Client
}

type brevoAddress struct {
	Email string `json:"email"`
	Name  string `json:"name,omitempty"`
}

type brevoEmail struct {
	Sender      brevoAddress   `json:"sender"`
	To          []brevoAddress `json:"to"`
	Subject     string         `json:"subject"`
	TextContent string         `json:"textContent"`
	HTMLContent string         `json:"htmlContent"`
}

// Send posts the message to /smtp/email.
func (b *Brevo) Send(ctx context.Context, msg Message) error {
	body, err := json.Marshal(brevoEmail{
		Sender:      brevoAddress{Email: b.From, Name: b.FromName},
		To:          []brevoAddress{{Email: msg.To}},
		Subject:     msg.Subject,
		TextContent: msg.Text,
		HTMLContent: textToHTML(msg.Text),
	})
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimSuffix(b.BaseURL, "/")+"/smtp/email", bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("api-key", b.APIKey)
	client := b.Client
	if client == nil {
		client = &http.Client{Timeout: 10 * time.Second}
	}
	resp, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("brevo: %w", err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode/100 != 2 {
		// Brevo's error body names the problem; it does not echo the key.
		detail, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return fmt.Errorf("brevo: %s: %s", resp.Status, bytes.TrimSpace(detail))
	}
	return nil
}

// textToHTML escapes plain text and keeps its paragraphs and links.
func textToHTML(text string) string {
	var out strings.Builder
	for paragraph := range strings.SplitSeq(text, "\n\n") {
		out.WriteString("<p>")
		for i, line := range strings.Split(paragraph, "\n") {
			if i > 0 {
				out.WriteString("<br>")
			}
			escaped := html.EscapeString(line)
			if strings.HasPrefix(line, "https://") || strings.HasPrefix(line, "http://") {
				escaped = `<a href="` + escaped + `">` + escaped + `</a>`
			}
			out.WriteString(escaped)
		}
		out.WriteString("</p>\n")
	}
	return out.String()
}

// DirMailer writes each message as a JSON file instead of sending it, for local
// development and the browser tests. It logs only that a message was written.
type DirMailer struct {
	Dir string

	mu sync.Mutex
	n  int
}

// Send writes the message to <Dir>/<time>-<n>.json, readable only by its owner.
func (d *DirMailer) Send(_ context.Context, msg Message) error {
	d.mu.Lock()
	d.n++
	name := fmt.Sprintf("%d-%d.json", time.Now().UnixNano(), d.n)
	d.mu.Unlock()
	data, err := json.Marshal(msg)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(d.Dir, 0o700); err != nil {
		return err
	}
	path := filepath.Join(d.Dir, name)
	if err := os.WriteFile(path, data, 0o600); err != nil {
		return err
	}
	log.Printf("mail: wrote %q to %s", msg.Subject, path)
	return nil
}
