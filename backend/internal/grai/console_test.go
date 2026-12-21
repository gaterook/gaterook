package grai

import (
	"bufio"
	"context"
	"errors"
	"io"
	"net"
	"strings"
	"testing"
)

func TestConsoleBuilds(t *testing.T) {
	for _, build := range []string{version + "+12.g1234abc", version + "+21.gf144fa5.dirty", version + "+dirty"} {
		if supportedBuild(build, 0) || supportedBuild(build, 2) || !supportedBuild(build, 1) {
			t.Fatal("unexpected console capability for", build)
		}
	}
	for _, build := range []string{"other", version + "-dev", version + "+other", version + "+1.g1234abc.dirty.extra", version + "0+dirty"} {
		if supportedBuild(build, 1) {
			t.Fatal("unexpected build", build)
		}
	}
	if !supportedBuild(version, 0) {
		t.Fatal("the pinned release must remain available for discovery")
	}
	meta := daemonInfo{Instance: strings.Repeat("a", 32), Version: version}
	if page, err := openConsole(t.Context(), "", meta, ""); !errors.Is(err, incompatible) || page != (ConsolePage{}) {
		t.Fatal("legacy daemon should require a console update")
	}
	meta.GateRookConsole = 1
	meta.Instance = "invalid"
	if _, err := openConsole(t.Context(), "", meta, ""); !errors.Is(err, consoleDenied) {
		t.Fatal("accepted an invalid daemon identity")
	}
}

func TestConsoleHandoff(t *testing.T) {
	meta := daemonInfo{PID: 1234, Instance: strings.Repeat("a", 32)}
	url := "http://127.0.0.1:54321/t/" + strings.Repeat("c", 64)
	response := `{"instance":"` + meta.Instance + `","url":"` + url + `"}` + "\n"
	for _, tc := range []struct {
		name, code, reply string
		failCheck         int
		want              error
	}{
		{"release", "", response, 0, nil},
		{"development", "012345", response, 0, nil},
		{"untrusted", "000123", response, 1, consoleDenied},
		{"trust lost during pairing", "000123", response, 2, consoleDenied},
		{"cancelled", "012345", "{\"error\":\"CANCELLED\"}\n", 0, context.Canceled},
		{"denied", "", "{\"error\":\"DENIED\"}\n", 0, consoleDenied},
		{"stale instance", "", strings.Replace(response, meta.Instance, strings.Repeat("f", 32), 1), 0, consoleDenied},
		{"repeated field", "", strings.Replace(response, "{", `{"url":"opaque",`, 1), 0, consoleDenied},
		{"extra data", "", strings.Replace(response, "{", `{"error":"DENIED",`, 1), 0, consoleDenied},
		{"duplicate response", "", response + response, 0, consoleDenied},
		{"incomplete", "", strings.TrimSpace(response), 0, consoleDenied},
		{"oversized", "", strings.Repeat(" ", 1024) + response, 0, consoleDenied},
		{"wrong host", "", strings.Replace(response, "127.0.0.1", "127.0.0.1.invalid", 1), 0, consoleDenied},
		{"credential", "", strings.Replace(response, "127.0.0.1", "user@127.0.0.1", 1), 0, consoleDenied},
		{"unprivileged ports only", "", strings.Replace(response, "54321", "1023", 1), 0, consoleDenied},
		{"port out of range", "", strings.Replace(response, "54321", "65536", 1), 0, consoleDenied},
		{"malformed ticket", "", strings.Replace(response, "/t/c", "/t/G", 1), 0, consoleDenied},
		{"unexpected path", "", strings.Replace(response, "/t/", "/other/", 1), 0, consoleDenied},
		{"query string", "", strings.Replace(response, url, url+"?redirect=elsewhere", 1), 0, consoleDenied},
	} {
		t.Run(tc.name, func(t *testing.T) {
			client, server := net.Pipe()
			request := make(chan string, 1)
			go func() {
				defer server.Close()
				line, _ := bufio.NewReader(server).ReadString('\n')
				request <- line
				_, _ = io.WriteString(server, tc.reply)
			}()
			checks := 0
			page, err := consoleExchange(t.Context(), client, meta, tc.code, func() bool {
				checks++
				return checks != tc.failCheck
			})
			client.Close()
			line := <-request
			expected := `{"channel":"gaterook-console-v1","instance":"` + meta.Instance + `","pairing":"` + tc.code + `"}` + "\n"
			if tc.failCheck == 1 {
				expected = ""
			}
			if line != expected {
				t.Fatal("unexpected request")
			}
			if !errors.Is(err, tc.want) {
				t.Fatal("unexpected error disposition")
			}
			if err != nil {
				if page != (ConsolePage{}) || strings.Contains(err.Error(), url) {
					t.Fatal("exposed a rejected ticket")
				}
			} else if page != (ConsolePage{URL: url, PID: meta.PID}) || checks != 2 {
				t.Fatal("missing ticket, peer PID or trust check")
			}
		})
	}
}

func TestConsoleCancelsPendingPairing(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	client, server := net.Pipe()
	defer client.Close()
	defer server.Close()
	go func() {
		_, _ = bufio.NewReader(server).ReadString('\n')
		cancel()
	}()
	if page, err := consoleExchange(ctx, client, daemonInfo{}, "012345", func() bool { return true }); err == nil || page != (ConsolePage{}) {
		t.Fatal("succeeded after cancellation")
	}
}
