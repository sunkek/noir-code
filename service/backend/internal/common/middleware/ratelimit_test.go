package middleware

import (
	"bufio"
	"fmt"
	"net"
	"net/http"
	"testing"
	"time"

	gf "github.com/gofiber/fiber/v3"

	"github.com/noircode/backend/internal/common/e"
)

// Fiber hands out header values that point into a buffer it reuses for the next
// request on the connection. A limiter that keeps such a value as its key loses
// count of the caller as soon as someone else's request overwrites it. This needs
// real connections: the reuse is per connection.
func TestRateLimitKeyOutlivesTheRequest(t *testing.T) {
	// Behind a trusted proxy, c.IP() (the default key) is a header value.
	app := gf.New(gf.Config{
		TrustProxy:         true,
		TrustProxyConfig:   gf.TrustProxyConfig{Loopback: true},
		ProxyHeader:        gf.HeaderXForwardedFor,
		EnableIPValidation: true,
		ErrorHandler:       func(c gf.Ctx, err error) error { return c.SendStatus(e.HTTPStatus(err)) },
	})
	app.Use(RateLimit(RateLimitConfig{
		Max:    1,
		Window: time.Minute,
	}))
	app.Get("/", func(c gf.Ctx) error { return c.SendStatus(http.StatusOK) })

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	go func() { _ = app.Listener(ln, gf.ListenConfig{DisableStartupMessage: true}) }()
	t.Cleanup(func() { _ = app.Shutdown() })

	dial := func() net.Conn {
		conn, err := net.Dial("tcp", ln.Addr().String())
		if err != nil {
			t.Fatalf("dial: %v", err)
		}
		t.Cleanup(func() { _ = conn.Close() })
		return conn
	}
	get := func(conn net.Conn, client string) int {
		t.Helper()
		if _, err := fmt.Fprintf(conn, "GET / HTTP/1.1\r\nHost: x\r\nX-Forwarded-For: %s\r\n\r\n", client); err != nil {
			t.Fatalf("write: %v", err)
		}
		resp, err := http.ReadResponse(bufio.NewReader(conn), nil)
		if err != nil {
			t.Fatalf("read response: %v", err)
		}
		_ = resp.Body.Close()
		return resp.StatusCode
	}

	first, second := dial(), dial()
	if got := get(first, "203.0.113.1"); got != http.StatusOK {
		t.Fatalf("first request from A = %d, want 200", got)
	}
	if got := get(first, "203.0.113.2"); got != http.StatusOK {
		t.Fatalf("first request from B = %d, want 200", got)
	}
	if got := get(second, "203.0.113.1"); got != http.StatusTooManyRequests {
		t.Errorf("second request from A = %d, want 429: its count was lost", got)
	}
}
