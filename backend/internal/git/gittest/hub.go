package gittest

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/cgi"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gaterook/gaterook/backend/internal/programs"
)

// Hub is a stand-in for github.com. Git asks for the real address, and the copy
// of Git that a test starts goes there through a proxy that leads nowhere else.
// So the test covers what GateRook would send, and nothing leaves the computer.
type Hub struct {
	// Accounts holds the token of each account.
	Accounts map[string]string
	// Bin is the only folder where GateRook finds programs. It has the copy of Git.
	Bin string

	t        *testing.T
	git, dir string
	mu       sync.Mutex
	refuse   func(http.ResponseWriter, *http.Request) bool
	requests []string
	received int64
}

// GitHub starts the stand-in. It ends with the test.
func GitHub(t *testing.T) *Hub {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("The copy of Git is a shell script.")
	}
	git, err := programs.First(t.Context(), "git")
	if err != nil {
		t.Skip(err)
	}
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	h := &Hub{t: t, git: git.Path, dir: filepath.Join(root, "hub"), Bin: filepath.Join(root, "bin"), Accounts: map[string]string{}}
	certificate, pair := h.certificate(filepath.Join(root, "ca.pem"))
	site := httptest.NewUnstartedServer(http.HandlerFunc(h.serve))
	site.TLS = &tls.Config{Certificates: []tls.Certificate{pair}}
	site.StartTLS()
	t.Cleanup(func() {
		// A connection that Git left behind must not keep the test waiting.
		site.CloseClientConnections()
		site.Close()
	})
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodConnect || r.Host != "github.com:443" {
			t.Error("Git asked for another host", r.Method, r.Host)
			http.Error(w, "", http.StatusForbidden)
			return
		}
		there, err := net.Dial("tcp", site.Listener.Addr().String())
		if err != nil {
			http.Error(w, "", http.StatusBadGateway)
			return
		}
		here, _, err := w.(http.Hijacker).Hijack()
		if err != nil {
			there.Close()
			return
		}
		io.WriteString(here, "HTTP/1.1 200 OK\r\n\r\n")
		go func() { io.Copy(there, here); there.Close() }()
		go func() { io.Copy(here, there); here.Close() }()
	}))
	t.Cleanup(proxy.Close)
	// It keeps what a push was given, so that a test can look for a token there.
	h.Program("git", fmt.Sprintf("case \"$*\" in *' push --porcelain '*) { echo \"$@\"; /usr/bin/env; } >> '%s';; esac\nexec '%s' -c http.proxy=%s -c 'http.sslCAInfo=%s' \"$@\"\n", h.pushes(), git.Path, proxy.URL, certificate))
	places, own := programs.Places, programs.Dir
	programs.Places, programs.Dir = func() []string { return []string{h.Bin} }, ""
	t.Cleanup(func() { programs.Places, programs.Dir = places, own })
	return h
}

func (h *Hub) certificate(path string) (string, tls.Certificate) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		h.t.Fatal(err)
	}
	form := &x509.Certificate{
		SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "Stand-in for github.com"}, DNSNames: []string{"github.com"}, NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour),
		IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageDigitalSignature | x509.KeyUsageCertSign, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, form, form, &key.PublicKey, key)
	if err == nil {
		err = os.WriteFile(path, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), 0600)
	}
	if err != nil {
		h.t.Fatal(err)
	}
	return path, tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}
}

// serve answers like github.com, which wants a sign-in for every push.
func (h *Hub) serve(w http.ResponseWriter, r *http.Request) {
	user, token, _ := r.BasicAuth()
	h.mu.Lock()
	h.requests = append(h.requests, r.Method+" "+r.URL.RequestURI()+" "+user)
	h.received += max(r.ContentLength, 0)
	refuse := h.refuse
	h.mu.Unlock()
	switch {
	case user == "":
		w.Header().Set("WWW-Authenticate", `Basic realm="GitHub"`)
		http.Error(w, "", http.StatusUnauthorized)
	case h.Accounts[user] == "" || h.Accounts[user] != token:
		http.Error(w, "Invalid username or token.", http.StatusUnauthorized)
	case refuse != nil && refuse(w, r):
	default:
		(&cgi.Handler{Path: h.git, Args: []string{"http-backend"}, Stderr: io.Discard, Env: []string{
			"GIT_PROJECT_ROOT=" + h.dir, "GIT_HTTP_EXPORT_ALL=1", "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=" + os.DevNull, "PATH=/usr/bin:/bin",
		}}).ServeHTTP(w, r)
	}
}

// Program puts a script into the folder of programs.
func (h *Hub) Program(name, script string) {
	h.t.Helper()
	err := os.MkdirAll(h.Bin, 0700)
	if err == nil {
		err = os.WriteFile(filepath.Join(h.Bin, name), []byte("#!/bin/sh\n"+script), 0700)
	}
	if err != nil {
		h.t.Fatal(err)
	}
}

// Create makes an empty repository, and returns its folder.
func (h *Hub) Create(scope string) string {
	h.t.Helper()
	dir := filepath.Join(h.dir, scope+".git")
	if err := os.MkdirAll(dir, 0700); err != nil {
		h.t.Fatal(err)
	}
	h.Git(dir, "init", "--quiet", "--bare", "--initial-branch=main")
	h.Git(dir, "config", "http.receivepack", "true")
	return dir
}

// Git runs the real program in a folder, without the settings of this computer.
func (h *Hub) Git(dir string, args ...string) string {
	h.t.Helper()
	cmd := exec.Command(h.git, args...)
	cmd.Dir = dir
	cmd.Env = []string{
		"HOME=" + h.dir, "PATH=/usr/bin:/bin", "LANG=C", "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=" + os.DevNull,
		"GIT_AUTHOR_NAME=Developer", "GIT_AUTHOR_EMAIL=developer@example.com", "GIT_COMMITTER_NAME=Developer", "GIT_COMMITTER_EMAIL=developer@example.com",
	}
	out, err := cmd.CombinedOutput()
	if err != nil {
		h.t.Fatal(args, string(out), err)
	}
	return strings.TrimSpace(string(out))
}

// Refuse asks a function first how to answer an account. The repository answers
// when the function returns false, and always once it is nil again.
func (h *Hub) Refuse(answer func(http.ResponseWriter, *http.Request) bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.refuse = answer
}

// Requests returns what arrived since the last call, each with its account, and
// how much was sent.
func (h *Hub) Requests() (list []string, received int64) {
	h.mu.Lock()
	defer h.mu.Unlock()
	list, received = h.requests, h.received
	h.requests, h.received = nil, 0
	return list, received
}

func (h *Hub) pushes() string { return filepath.Join(filepath.Dir(h.Bin), "pushes") }

// Pushes returns the arguments and the variables that Git got for each push.
func (h *Hub) Pushes() string {
	h.t.Helper()
	data, err := os.ReadFile(h.pushes())
	if err != nil {
		h.t.Fatal(err)
	}
	return string(data)
}
