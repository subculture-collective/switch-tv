package preview

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"image"
	"image/color"
	_ "image/gif" // registers the decoder for image.Decode, as the two below do
	"image/jpeg"
	_ "image/png"
	"io"
	"mime"
	"net/http"
	"net/url"
	"strings"

	"golang.org/x/image/draw"
	_ "golang.org/x/image/webp"
	"golang.org/x/net/html"
	"golang.org/x/net/html/charset"
)

const (
	// maxTitle and maxDescription are in characters.
	maxTitle       = 200
	maxDescription = 300
	// maxPixels is the largest image decoded, and imageSide the longest side of
	// the one sent.
	maxPixels = 12_000_000
	imageSide = 480
)

var errNoPreview = errors.New("no preview")

// fetch reads the page or image at target.
func (h *Handler) fetch(ctx context.Context, target *url.URL) (*Preview, error) {
	resp, err := h.open(ctx, target)
	if err != nil {
		return nil, err
	}
	defer func() { _ = resp.Body.Close() }()
	// The address after any redirects.
	from := resp.Request.URL
	p := &Preview{Site: siteName(from)}
	contentType := resp.Header.Get("Content-Type")
	mediaType, _, _ := mime.ParseMediaType(contentType)
	switch {
	case mediaType == "text/html" || mediaType == "application/xhtml+xml":
		body, err := charset.NewReader(io.LimitReader(resp.Body, maxBytes), contentType)
		if err != nil {
			return nil, err
		}
		page := parsePage(body)
		p.Title, p.Description = page.title, page.description
		if page.image != "" {
			// A page whose image cannot be had still has its text.
			p.Image, _ = h.fetchImage(ctx, from, page.image)
		}
	case strings.HasPrefix(mediaType, "image/"):
		if p.Image, err = h.thumbnail(resp.Body); err != nil {
			return nil, err
		}
	}
	if p.Title == "" && p.Description == "" && p.Image == "" {
		return nil, errNoPreview
	}
	return p, nil
}

// open starts reading target; the caller closes the body.
func (h *Handler) open(ctx context.Context, target *url.URL) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target.String(), nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", "Mozilla/5.0 (compatible; LinkPreview/1.0)")
	req.Header.Set("Accept", "text/html,image/*;q=0.9,*/*;q=0.1")
	resp, err := h.client.Do(req)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusOK {
		_ = resp.Body.Close()
		return nil, errNoPreview
	}
	return resp, nil
}

// fetchImage reads the image that a page at from names as ref.
func (h *Handler) fetchImage(ctx context.Context, from *url.URL, ref string) (string, error) {
	u, err := from.Parse(ref)
	if err != nil {
		return "", err
	}
	target, err := parseURL(u.String())
	if err != nil {
		return "", err
	}
	resp, err := h.open(ctx, target)
	if err != nil {
		return "", err
	}
	defer func() { _ = resp.Body.Close() }()
	return h.thumbnail(resp.Body)
}

// thumbnail reads an image and returns a small JPEG of it as a data URL. What
// the site sent is never passed on.
func (h *Handler) thumbnail(body io.Reader) (string, error) {
	data, err := io.ReadAll(io.LimitReader(body, maxBytes+1))
	if err != nil {
		return "", err
	}
	if len(data) > maxBytes {
		return "", errors.New("image too large")
	}
	// The size comes first, as a small file may unpack to an enormous image.
	cfg, _, err := image.DecodeConfig(bytes.NewReader(data))
	if err != nil {
		return "", err
	}
	if cfg.Width < 1 || cfg.Height < 1 || int64(cfg.Width)*int64(cfg.Height) > maxPixels {
		return "", fmt.Errorf("image of %d by %d pixels", cfg.Width, cfg.Height)
	}
	h.decoding.Lock()
	defer h.decoding.Unlock()
	img, _, err := image.Decode(bytes.NewReader(data))
	if err != nil {
		return "", err
	}
	width, height := fit(img.Bounds().Dx(), img.Bounds().Dy(), imageSide)
	small := image.NewRGBA(image.Rect(0, 0, width, height))
	// JPEG has no transparency.
	draw.Draw(small, small.Bounds(), image.NewUniform(color.White), image.Point{}, draw.Src)
	draw.CatmullRom.Scale(small, small.Bounds(), img, img.Bounds(), draw.Over, nil)
	var out bytes.Buffer
	if err := jpeg.Encode(&out, small, &jpeg.Options{Quality: 80}); err != nil {
		return "", err
	}
	return "data:image/jpeg;base64," + base64.StdEncoding.EncodeToString(out.Bytes()), nil
}

// fit scales width and height down until neither is over side.
func fit(width, height, side int) (int, int) {
	longest := max(width, height)
	if longest <= side {
		return width, height
	}
	return max(1, width*side/longest), max(1, height*side/longest)
}

// page is what a page's head says about it.
type page struct{ title, description, image string }

// parsePage reads the Open Graph tags of an HTML page, or the tags that Twitter
// and search engines read if it has none.
func parsePage(body io.Reader) page {
	tags := map[string]string{}
	z := html.NewTokenizer(body)
	for inTitle := false; ; {
		kind := z.Next()
		if kind == html.ErrorToken {
			break
		}
		token := z.Token()
		switch {
		case kind == html.TextToken && inTitle:
			if tags["title"] == "" {
				tags["title"] = token.Data
			}
		case token.Data == "meta":
			var name, content string
			for _, a := range token.Attr {
				switch a.Key {
				case "property", "name":
					name = strings.ToLower(a.Val)
				case "content":
					content = a.Val
				}
			}
			if tags[name] == "" {
				tags[name] = content
			}
		}
		inTitle = kind == html.StartTagToken && token.Data == "title"
	}
	first := func(names ...string) string {
		for _, name := range names {
			if text := strings.TrimSpace(tags[name]); text != "" {
				return text
			}
		}
		return ""
	}
	return page{
		title:       shorten(first("og:title", "twitter:title", "title"), maxTitle),
		description: shorten(first("og:description", "twitter:description", "description"), maxDescription),
		image:       first("og:image", "og:image:url", "twitter:image"),
	}
}

// shorten puts text on one line of at most limit characters.
func shorten(text string, limit int) string {
	text = strings.Join(strings.Fields(strings.ToValidUTF8(text, "")), " ")
	if runes := []rune(text); len(runes) > limit {
		return string(runes[:limit-1]) + "…"
	}
	return text
}
