package api

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"fnos-store/internal/config"
	"fnos-store/internal/core"
	"fnos-store/internal/platform"
	"fnos-store/internal/source"
)

func setCustomMirror(t *testing.T, p *installPipeline, address string) {
	t.Helper()
	cfg := p.configMgr.Get()
	cfg.Mirror, cfg.CustomGitHubMirror = "custom", address
	if err := p.configMgr.SaveConfig(cfg); err != nil {
		t.Fatal(err)
	}
}

// slowMirror serves the start of a package, reports it, and then waits.
func slowMirror(t *testing.T, release <-chan struct{}, body []byte) (*httptest.Server, <-chan struct{}) {
	t.Helper()
	started := make(chan struct{}, 4)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write(body[:10])
		w.(http.Flusher).Flush()
		started <- struct{}{}
		select {
		case <-release:
			_, _ = w.Write(body[10:])
		case <-r.Context().Done():
		}
	}))
	t.Cleanup(srv.Close)
	return srv, started
}

func demoPackage(t *testing.T, app core.AppInfo) []byte {
	t.Helper()
	resp, err := http.Get(app.DownloadURL)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	return body
}

func TestChangingTheMirrorLeavesARunningDownloadAlone(t *testing.T) {
	p, app, stream, _ := confirmationTestPipeline(t, &stubAppCenter{})
	body := demoPackage(t, app)
	release := make(chan struct{})
	old, started := slowMirror(t, release, body)
	var newHits atomic.Int32
	next := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		newHits.Add(1)
		_, _ = w.Write(body)
	}))
	defer next.Close()
	setCustomMirror(t, p, old.URL)

	done := make(chan error, 1)
	go func() { _, err := p.downloadFpk(t.Context(), stream, app); done <- err }()
	<-started
	setCustomMirror(t, p, next.URL)
	close(release)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if newHits.Load() != 0 {
		t.Error("the running download moved to the new mirror without being asked")
	}
}

func TestSwitchMovesARunningDownload(t *testing.T) {
	p, app, stream, recorder := confirmationTestPipeline(t, &stubAppCenter{})
	body := demoPackage(t, app)
	old, started := slowMirror(t, nil, body)
	next := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write(body) }))
	defer next.Close()
	setCustomMirror(t, p, old.URL)

	type result struct {
		path string
		err  error
	}
	done := make(chan result, 1)
	go func() { path, err := p.downloadFpk(t.Context(), stream, app); done <- result{path, err} }()
	<-started
	setCustomMirror(t, p, next.URL)
	if got := p.transfers.switchAll(transferDocker); len(got) != 0 {
		t.Errorf("a docker switch touched %v", got)
	}
	if got := p.transfers.switchAll(transferGitHub); !slices.Equal(got, []string{app.AppName}) {
		t.Errorf("switched %v", got)
	}
	select {
	case r := <-done:
		if r.err != nil {
			t.Fatal(r.err)
		}
		if got, _ := os.ReadFile(r.path); string(got) != string(body) {
			t.Error("the restarted download is not the whole package")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the download did not move to the new mirror")
	}
	if strings.Contains(recorder.Body.String(), `"step":"error"`) {
		t.Error("switching surfaced as an error")
	}
	if got := p.transfers.switchAll(transferGitHub); len(got) != 0 {
		t.Errorf("a finished download is still active: %v", got)
	}
}

func TestCancelBeatsSwitch(t *testing.T) {
	var s sourceSwitch
	ctx, cancel := context.WithCancel(t.Context())
	var runs int
	err := s.run(ctx, transferGitHub, "demo", func(attempt context.Context) error {
		runs++
		s.switchAll(transferGitHub)
		cancel()
		return attempt.Err()
	})
	if runs != 1 || !errors.Is(err, context.Canceled) {
		t.Errorf("runs = %d, err = %v", runs, err)
	}
}

func TestSwitchRestartsADockerPullOnly(t *testing.T) {
	var s sourceSwitch
	var runs int
	err := s.run(t.Context(), transferDocker, "demo", func(attempt context.Context) error {
		if runs++; runs == 1 {
			s.switchAll(transferDocker)
		}
		return attempt.Err()
	})
	if runs != 2 || err != nil {
		t.Errorf("runs = %d, err = %v", runs, err)
	}
	failure := errors.New("disk full")
	runs = 0
	if err := s.run(t.Context(), transferDocker, "demo", func(context.Context) error { runs++; return failure }); !errors.Is(err, failure) || runs != 1 {
		t.Errorf("an ordinary failure was retried: runs = %d, err = %v", runs, err)
	}
}

func TestWizardLookupStreamsAndItsPackageIsReused(t *testing.T) {
	stub := &stubAppCenter{wizard: &platform.AppWizard{AppName: "demo", HasWizard: true}}
	p, app, stream, recorder := confirmationTestPipeline(t, stub)
	body := demoPackage(t, app)
	var hits atomic.Int32
	mirror := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		hits.Add(1)
		_, _ = w.Write(body)
	}))
	defer mirror.Close()
	setCustomMirror(t, p, mirror.URL)

	w, err := p.fetchWizard(t.Context(), stream, app)
	if err != nil || !w.HasWizard {
		t.Fatalf("wizard = %+v, err = %v", w, err)
	}
	for _, want := range []string{`"step":"downloading"`, `"step":"preparing"`, `"mirror":"`} {
		if !strings.Contains(recorder.Body.String(), want) {
			t.Errorf("the lookup did not report %s", want)
		}
	}
	path, err := p.downloadFpk(t.Context(), stream, app)
	if err != nil {
		t.Fatal(err)
	}
	if hits.Load() != 1 {
		t.Errorf("the package was fetched %d times, want once", hits.Load())
	}

	// A file changed on disk, or a new release, is fetched again.
	if err := os.WriteFile(path, []byte("tampered"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := p.downloadFpk(t.Context(), stream, app); err != nil || hits.Load() != 2 {
		t.Errorf("a changed file was reused: hits = %d, err = %v", hits.Load(), err)
	}
	app.DownloadURL = strings.Replace(app.DownloadURL, "/demo.fpk", "/v2/demo.fpk", 1)
	if _, err := p.downloadFpk(t.Context(), stream, app); err != nil || hits.Load() != 3 {
		t.Errorf("another release reused the old package: hits = %d, err = %v", hits.Load(), err)
	}
}

func TestSourceLabels(t *testing.T) {
	cfg := config.Config{Mirror: "gh-proxy", DockerMirror: "daocloud"}
	const file = "https://github.com/o/r/releases/download/v1/a.fpk"
	labels := map[string]bool{}
	for _, url := range config.GitHubDownloadURLs(cfg, file) {
		label := config.GitHubSourceLabel(url, cfg)
		if label == "" || labels[label] {
			t.Errorf("%s has label %q", url, label)
		}
		labels[label] = true
	}
	const image = "ghcr.io/o/r:1"
	selected, others := config.DockerPullRefs(image, cfg)
	for _, ref := range append(others, selected) {
		if ref != "" && config.DockerSourceLabel(ref, image, cfg) == "" {
			t.Errorf("%s has no label", ref)
		}
	}
}

func TestCatalogWizard(t *testing.T) {
	for raw, want := range map[string]*bool{
		"":      nil,
		"null":  nil,
		`{"a"}`: nil,
		"[]":    new(bool),
		`[{"stepTitle":"端口","items":[{"type":"text","field":"wizard_port"}]}]`: ptr(true),
	} {
		got := catalogWizard(core.AppInfo{AppName: "demo", InstallWizard: []byte(raw)})
		switch {
		case (got == nil) != (want == nil):
			t.Errorf("%q: got %+v", raw, got)
		case got != nil && (got.HasWizard != *want || (string(got.Content) == raw) != *want):
			t.Errorf("%q: got %+v", raw, got)
		}
	}
}

func ptr[T any](v T) *T { return &v }

// Confirming a signature restarts the install; it must not restart the download.
func TestConfirmationKeepsThePackage(t *testing.T) {
	stub := &stubAppCenter{installWizardErr: platform.ErrPackageConfirmationRequired}
	p, app, stream, _ := confirmationTestPipeline(t, stub)
	body := demoPackage(t, app)
	var hits atomic.Int32
	mirror := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		hits.Add(1)
		_, _ = w.Write(body)
	}))
	defer mirror.Close()
	setCustomMirror(t, p, mirror.URL)
	for range 2 {
		p.runStandard(t.Context(), stream, "install", app, nil, func(context.Context) error { return nil })
	}
	if hits.Load() != 1 {
		t.Errorf("the package was fetched %d times, want once", hits.Load())
	}
}

type wizardAppCenter struct {
	*stubAppCenter
	fetch func(path string) (*platform.AppWizard, error)
}

func (s *wizardAppCenter) FetchWizard(_ context.Context, path string) (*platform.AppWizard, error) {
	return s.fetch(path)
}

// Another user's install deletes the shared package when it ends.
func TestWizardLookupSurvivesLosingThePackage(t *testing.T) {
	stub := &stubAppCenter{}
	p, app, stream, _ := confirmationTestPipeline(t, stub)
	calls := 0
	p.ac = &wizardAppCenter{stub, func(path string) (*platform.AppWizard, error) {
		if calls++; calls == 1 {
			if err := os.Remove(path); err != nil {
				t.Error(err)
			}
		}
		if _, err := os.Stat(path); err != nil {
			return nil, err
		}
		return &platform.AppWizard{AppName: "demo", HasWizard: true}, nil
	}}
	if w, err := p.fetchWizard(t.Context(), stream, app); err != nil || !w.HasWizard || calls != 2 {
		t.Errorf("wizard = %+v, err = %v, calls = %d", w, err, calls)
	}

	broken := errors.New("unreadable package")
	calls = 0
	p.ac = &wizardAppCenter{stub, func(string) (*platform.AppWizard, error) { calls++; return nil, broken }}
	if _, err := p.fetchWizard(t.Context(), stream, app); !errors.Is(err, broken) || calls != 1 {
		t.Errorf("err = %v after %d calls, want the package's own error once", err, calls)
	}
}

func TestSelfUpdateConfirmationKeepsThePackage(t *testing.T) {
	stub := &stubAppCenter{}
	p, app, stream, _ := confirmationTestPipeline(t, stub)
	var staged string
	p.ac = &wizardAppCenter{stub, func(path string) (*platform.AppWizard, error) {
		staged = path
		return nil, platform.ErrPackageConfirmationRequired
	}}
	p.runSelfUpdate(t.Context(), stream, app)
	if _, err := os.Stat(staged); err != nil {
		t.Errorf("the package awaiting confirmation is gone: %v", err)
	}
}

func apiTestServer(t *testing.T, form string) *Server {
	t.Helper()
	stub := &stubAppCenter{wizard: &platform.AppWizard{AppName: "demo", HasWizard: true}}
	p, app, _, _ := confirmationTestPipeline(t, stub)
	registry := core.NewRegistry()
	registry.Merge(nil, []source.RemoteApp{{
		AppName: "demo", Version: "1.0.0", FpkURL: app.DownloadURL, InstallWizard: []byte(form),
	}}, nil)
	s := &Server{Mux: http.NewServeMux(), ac: stub, registry: registry, pipeline: p, configMgr: p.configMgr, queue: p.queue}
	s.routes()
	return s
}

func TestWizardEndpoint(t *testing.T) {
	for _, tc := range []struct{ name, form, accept, contentType, want, not string }{
		{"catalog, plain", `[]`, "", "application/json", `"has_wizard":false`, "downloading"},
		{"catalog, stream", `[{"stepTitle":"s"}]`, "text/event-stream", "text/event-stream", `"stepTitle":"s"`, "downloading"},
		{"package, plain", ``, "", "application/json", `"has_wizard":true`, "downloading"},
		{"package, stream", ``, "text/event-stream", "text/event-stream", `"step":"downloading"`, `"error"`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			request := httptest.NewRequest(http.MethodGet, "/api/apps/demo/wizard", nil)
			request.Header.Set("Accept", tc.accept)
			recorder := httptest.NewRecorder()
			apiTestServer(t, tc.form).Mux.ServeHTTP(recorder, request)
			body := recorder.Body.String()
			if recorder.Code != http.StatusOK || !strings.Contains(recorder.Header().Get("Content-Type"), tc.contentType) ||
				!strings.Contains(body, tc.want) || strings.Contains(body, tc.not) {
				t.Errorf("%d %s\n%s", recorder.Code, recorder.Header().Get("Content-Type"), body)
			}
			if tc.accept != "" && !strings.Contains(body, `"step":"wizard"`) {
				t.Errorf("the stream has no final answer:\n%s", body)
			}
		})
	}
}

func TestSwitchEndpoint(t *testing.T) {
	s := apiTestServer(t, "")
	post := func(body string) *httptest.ResponseRecorder {
		recorder := httptest.NewRecorder()
		s.Mux.ServeHTTP(recorder, httptest.NewRequest(http.MethodPost, "/api/downloads/switch", strings.NewReader(body)))
		return recorder
	}
	for _, body := range []string{"", `{"kind":"npm"}`} {
		if got := post(body); got.Code != http.StatusBadRequest {
			t.Errorf("%q answered %d", body, got.Code)
		}
	}
	started, done := make(chan struct{}, 2), make(chan error, 1)
	attempts := 0
	go func() {
		done <- s.pipeline.transfers.run(t.Context(), transferDocker, "demo", func(ctx context.Context) error {
			attempts++
			started <- struct{}{}
			if attempts > 1 {
				return nil
			}
			<-ctx.Done()
			return ctx.Err()
		})
	}()
	<-started
	if got := post(`{"kind":"github"}`).Body.String(); !strings.Contains(got, `"switched":[]`) {
		t.Errorf("a package switch touched a Docker pull: %s", got)
	}
	if got := post(`{"kind":"docker"}`).Body.String(); !strings.Contains(got, `"switched":["demo"]`) {
		t.Errorf("the pull was not switched: %s", got)
	}
	if err := <-done; err != nil || attempts != 2 {
		t.Errorf("err = %v after %d attempts", err, attempts)
	}
}
