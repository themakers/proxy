// egress is the proxy's container: it serves the tunnel protocol (PROTOCOL.md)
// for the tunnels the Worker hands it, and opens their TCP connections itself
// — also to Cloudflare's addresses, which connect() inside a Worker may not
// reach. Access is the Worker's: the container is reachable through its
// Durable Object only.
package main

import (
	"context"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"time"

	"github.com/coder/websocket"
)

const listenAddress = ":8080"

func main() {
	server := &http.Server{
		Addr:              listenAddress,
		Handler:           newHandler(&net.Dialer{Timeout: 10 * time.Second}),
		ReadHeaderTimeout: 10 * time.Second,
	}
	slog.Info("egress listening", "address", listenAddress)
	if err := server.ListenAndServe(); err != nil {
		slog.Error("egress stopped", "error", err)
		os.Exit(1)
	} else {
		// ListenAndServe returns only with an error
	}
}

type dialer interface {
	DialContext(ctx context.Context, network, address string) (net.Conn, error)
}

func newHandler(dial dialer) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/health", func(resp http.ResponseWriter, _ *http.Request) {
		// not kept alive: the runtime's pool would hand this connection to the
		// next request, and a reused connection breaks the WebSocket upgrade
		// (workers-sdk#16194)
		resp.Header().Set("Connection", "close")
		resp.WriteHeader(http.StatusOK)
	})
	mux.HandleFunc("/", func(resp http.ResponseWriter, req *http.Request) {
		serveTunnel(dial, resp, req)
	})
	return mux
}

func serveTunnel(dial dialer, resp http.ResponseWriter, req *http.Request) {
	target := req.Header.Get("X-Proxy-Target")

	conn, err := websocket.Accept(resp, req, nil)
	if err != nil {
		slog.Warn("not a tunnel request", "error", err)
		return
	}

	ctx := req.Context()
	if _, _, err := net.SplitHostPort(target); err != nil {
		refuse(ctx, conn, "target_invalid")
	} else if tcp, err := dial.DialContext(ctx, "tcp", target); err != nil {
		slog.Warn("connect failed", "target", target, "error", err)
		refuse(ctx, conn, "connect_failed")
	} else if err := conn.Write(ctx, websocket.MessageText, []byte("ok")); err != nil {
		_ = tcp.Close()
		_ = conn.CloseNow()
	} else {
		slog.Info("tunnel", "target", target)
		pipe(conn, websocket.NetConn(context.WithoutCancel(ctx), conn, websocket.MessageBinary), tcp)
	}
}

func refuse(ctx context.Context, conn *websocket.Conn, code string) {
	if err := conn.Write(ctx, websocket.MessageText, []byte(code)); err != nil {
		_ = conn.CloseNow()
	} else {
		_ = conn.Close(websocket.StatusPolicyViolation, code)
	}
}

// pipe copies both ways; the end of either direction ends both (no half-close).
// The WebSocket is closed through conn, not the stream: closing the stream
// cancels its pending read, which drops the connection before the close frame.
func pipe(conn *websocket.Conn, client, target net.Conn) {
	done := make(chan struct{}, 2)
	go copyAndSignal(target, client, done)
	go copyAndSignal(client, target, done)
	<-done
	_ = target.Close()
	_ = conn.Close(websocket.StatusNormalClosure, "tunnel closed")
	<-done
}

// An error here is the end of the tunnel (a side closed or failed): the other
// direction is closed after it, and there is no one to report it to.
func copyAndSignal(dst, src net.Conn, done chan<- struct{}) {
	_, _ = io.Copy(dst, src)
	done <- struct{}{}
}
