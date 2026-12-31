package api

import (
	"context"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"fnos-store/internal/config"
	"fnos-store/internal/core"
)

// fakeDocker answers the three Engine API calls a pull makes.
type fakeDocker struct {
	mu    sync.Mutex
	pulls []string
	tags  []string
	untag []string
	pull  func(w http.ResponseWriter, r *http.Request, ref string)
}

func (f *fakeDocker) start(t *testing.T) *dockerEngine {
	t.Helper()
	dir, err := os.MkdirTemp("", "dk") // t.TempDir can exceed the socket path limit
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	socket := filepath.Join(dir, "s")
	ln, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		name := strings.TrimSuffix(strings.TrimPrefix(r.URL.Path, "/images/"), "/tag")
		f.mu.Lock()
		switch {
		case r.URL.Path == "/images/create":
			ref := q.Get("fromImage") + ":" + q.Get("tag")
			f.pulls = append(f.pulls, ref)
			f.mu.Unlock()
			f.pull(w, r, ref)
			return
		case r.Method == http.MethodDelete:
			f.untag = append(f.untag, name)
		default:
			f.tags = append(f.tags, name+" -> "+q.Get("repo")+":"+q.Get("tag"))
		}
		f.mu.Unlock()
	}))
	srv.Listener.Close()
	srv.Listener = ln
	srv.Start()
	t.Cleanup(srv.Close)
	return newDockerEngine(socket)
}

func testStream(t *testing.T) *sseStream {
	t.Helper()
	stream, err := newSSEStream(httptest.NewRecorder(), httptest.NewRequest(http.MethodPost, "/", nil), "app")
	if err != nil {
		t.Fatal(err)
	}
	return stream
}

func pullOK(w http.ResponseWriter, _ *http.Request, _ string) {
	fmt.Fprintln(w, `{"status":"Pulling fs layer","id":"a"}`)
	fmt.Fprintln(w, `{"status":"Pull complete","id":"a"}`)
}

// The daemon starts containers under the canonical name. An image left under
// the mirror's name only is downloaded a second time, from the blocked host.
func TestPulledImageGetsTheNameComposeUses(t *testing.T) {
	docker := &fakeDocker{pull: pullOK}
	engine := docker.start(t)
	images := parseDockerImages("services:\n  a:\n    image: ${DOCKER_MIRROR}ghcr.io/o/img:v${VERSION}\n", core.AppInfo{FpkVersion: "2"})
	if err := pullImage(context.Background(), engine, testStream(t), images[0], config.Config{DockerMirror: "nju-ghcr"}, ""); err != nil {
		t.Fatal(err)
	}
	if want := []string{"ghcr.nju.edu.cn/o/img:v2"}; !slices.Equal(docker.pulls, want) || !slices.Equal(docker.untag, want) {
		t.Errorf("pulls = %v, untagged = %v, want %v", docker.pulls, docker.untag, want)
	}
	if want := []string{"ghcr.nju.edu.cn/o/img:v2 -> ghcr.io/o/img:v2"}; !slices.Equal(docker.tags, want) {
		t.Errorf("tags = %v, want %v", docker.tags, want)
	}
}

func TestPullStopsOnFullDiskAndCancel(t *testing.T) {
	docker := &fakeDocker{pull: func(w http.ResponseWriter, _ *http.Request, _ string) {
		fmt.Fprintln(w, `{"error":"write /x: no space left on device"}`)
	}}
	err := pullImage(context.Background(), docker.start(t), testStream(t), "nginx", config.Config{DockerMirror: "daocloud"}, "")
	if err == nil || !strings.Contains(err.Error(), "空间不足") || len(docker.pulls) != 1 {
		t.Errorf("err = %v, pulls = %v", err, docker.pulls)
	}

	ctx, cancel := context.WithCancel(context.Background())
	docker = &fakeDocker{pull: func(_ http.ResponseWriter, r *http.Request, _ string) { cancel(); <-r.Context().Done() }}
	if err := pullImage(ctx, docker.start(t), testStream(t), "nginx", config.Config{DockerMirror: "daocloud"}, ""); err == nil || len(docker.pulls) != 1 {
		t.Errorf("cancel: err = %v, pulls = %v", err, docker.pulls)
	}
}

func TestPullStall(t *testing.T) {
	old := pullStallTimeout
	pullStallTimeout = 100 * time.Millisecond
	t.Cleanup(func() { pullStallTimeout = old })

	silent := func(lines string) *dockerEngine {
		return (&fakeDocker{pull: func(w http.ResponseWriter, r *http.Request, _ string) {
			fmt.Fprint(w, lines)
			w.(http.Flusher).Flush()
			select {
			case <-time.After(400 * time.Millisecond):
			case <-r.Context().Done():
			}
		}}).start(t)
	}
	report := func(int, int64) {}
	if err := silent(`{"status":"Downloading","id":"a","progressDetail":{"current":1,"total":9}}`).pull(context.Background(), "a/b:1", report); err != errPullStalled {
		t.Errorf("stalled download: %v", err)
	}
	if err := silent(`{"status":"Download complete","id":"a"}{"status":"Extracting","id":"a"}`).pull(context.Background(), "a/b:1", report); err != nil {
		t.Errorf("silent unpacking must not count as a stall: %v", err)
	}
}

func TestPullProgressCountsBytes(t *testing.T) {
	p := pullProgress{layers: map[string]*pullLayer{}}
	step := func(status, id string, current, total int64) int {
		e := pullEvent{Status: status, ID: id}
		e.Progress.Current, e.Progress.Total = current, total
		p.apply(e)
		return p.percent()
	}
	step("Pulling fs layer", "a", 0, 0)
	step("Pulling fs layer", "b", 0, 0)
	if got := step("Downloading", "a", 50, 100); got != 17 {
		t.Errorf("half of one of two layers = %d%%, want 17%%", got)
	}
	step("Pull complete", "a", 0, 0)
	if got := step("Pull complete", "b", 0, 0); got != 99 {
		t.Errorf("finished layers = %d%%, want 99%%", got)
	}
}

func TestPullErrorScope(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	for text, abort := range map[string]bool{
		"denied: this image is not in the allowlist":         false,
		"Get \"https://x/v2/\": context deadline exceeded":   false, // the mirror timed out, not us
		"write /var/lib/docker/tmp: no space left on device": true,
	} {
		if got := isPullAbortError(ctx, fmt.Errorf("%s", text)); got != abort {
			t.Errorf("%q: abort = %v, want %v", text, got, abort)
		}
	}
	cancel()
	if !isPullAbortError(ctx, fmt.Errorf("any")) {
		t.Error("a cancelled operation must stop")
	}
}

func TestImageRefs(t *testing.T) {
	for in, want := range map[string]string{
		"nginx:1.27-alpine":         "docker.io/library/nginx:1.27-alpine",
		"docker.io/nginx":           "docker.io/library/nginx",
		"qdtoday/qd:latest":         "docker.io/qdtoday/qd:latest",
		"localhost:5000/a:1":        "localhost:5000/a:1",
		"docker.cnb.cool/x/y/z:1":   "docker.cnb.cool/x/y/z:1",
		"cnk3x/xunlei@sha256:13a33": "docker.io/cnk3x/xunlei@sha256:13a33",
	} {
		if got := canonicalImageRef(in); got != want {
			t.Errorf("canonicalImageRef(%q) = %q, want %q", in, got, want)
		}
	}
	got := parseDockerImages("image: \"a/b:1\" # note\nimage: a/b:1\nimage: c:${TAG}\n", core.AppInfo{})
	if !slices.Equal(got, []string{"a/b:1"}) {
		t.Errorf("parseDockerImages = %v", got)
	}
	if name, tag := splitImageRef("localhost:5000/a"); name != "localhost:5000/a" || tag != "latest" {
		t.Errorf("registry port read as tag: %s %s", name, tag)
	}
}
