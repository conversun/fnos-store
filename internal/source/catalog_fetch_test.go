package source

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"sync/atomic"
	"testing"
	"time"

	"fnos-store/internal/config"
)

func TestFetchAppsFallsBackToCacheWhenBudgetExpires(t *testing.T) {
	const iconURL = "https://raw.githubusercontent.com/conversun/fnos-apps/main/icon.png"
	cachePath := writeCatalogTestCache(t, `{"apps":[{"appname":"cached","icon_url":"`+iconURL+`"}]}`)
	src := NewFNOSAppsSource(cachePath, "", nil)
	fetcher, attempts := stalledCatalogFetcher(t)
	src.fetcher = fetcher

	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	var statuses []string
	apps, err := src.FetchAppsWithProgress(ctx, func(p FetchProgress) {
		statuses = append(statuses, p.Status)
	})
	if err != nil {
		t.Fatal(err)
	}
	wantIcon := config.GitHubMirrorPrefix(config.DefaultMirror, config.Config{}) + iconURL
	if len(apps) != 1 || apps[0].AppName != "cached" || apps[0].IconURL != wantIcon {
		t.Fatalf("got %#v, want cached app with icon %q", apps, wantIcon)
	}
	if attempts.Load() != 1 || ctx.Err() != nil {
		t.Fatalf("got %d attempts and caller context error %v, want the budget to stop after one attempt", attempts.Load(), ctx.Err())
	}
	if want := []string{"trying", "failed"}; !slices.Equal(statuses, want) {
		t.Fatalf("got progress statuses %v, want %v", statuses, want)
	}
}

func TestFetchRecommendedAppsFallsBackToCacheWhenBudgetExpires(t *testing.T) {
	cachePath := writeCatalogTestCache(t, `{"apps":[{"name":"cached"}]}`)
	src := NewRecommendedSource(cachePath, "", nil)
	fetcher, attempts := stalledCatalogFetcher(t)
	src.fetcher = fetcher

	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	apps, err := src.FetchRecommendedApps(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(apps) != 1 || apps[0].Name != "cached" {
		t.Fatalf("got %#v, want cached recommendation", apps)
	}
	if attempts.Load() != 1 || ctx.Err() != nil {
		t.Fatalf("got %d attempts and caller context error %v, want the budget to stop after one attempt", attempts.Load(), ctx.Err())
	}
}

func TestFetchAppsUsesSuccessfulMirrorForIcons(t *testing.T) {
	const iconURL = "https://raw.githubusercontent.com/conversun/fnos-apps/main/icon.png"
	cfg := config.Config{Mirror: config.DefaultMirror}
	prefixes := config.GitHubFallbackPrefixes(cfg.Mirror, cfg)
	firstMirror, err := url.Parse(prefixes[0])
	if err != nil {
		t.Fatal(err)
	}
	src := NewFNOSAppsSource("", "", nil)
	src.fetcher.client = catalogTestClient(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Host == firstMirror.Host {
			<-r.Context().Done()
			return
		}
		_, _ = io.WriteString(w, `{"apps":[{"appname":"app","icon_url":"`+iconURL+`"},{"appname":"no-icon"}]}`)
	})
	src.fetcher.attemptTimeout = 250 * time.Millisecond
	src.fetcher.budget = 3 * time.Second

	var progress []FetchProgress
	apps, err := src.FetchAppsWithProgress(t.Context(), func(p FetchProgress) {
		progress = append(progress, p)
	})
	if err != nil {
		t.Fatal(err)
	}
	wantIcon := prefixes[1] + iconURL
	if len(apps) != 2 || apps[0].IconURL != wantIcon || apps[1].IconURL != "" {
		t.Fatalf("got %#v, want one icon with prefix %q and one missing icon", apps, prefixes[1])
	}
	if len(progress) != 4 ||
		progress[0].Status != "trying" || progress[1].Status != "failed" ||
		progress[2].Status != "trying" || progress[3].Status != "success" ||
		progress[1].URL != prefixes[0] || progress[3].URL != prefixes[1] {
		t.Fatalf("unexpected mirror progress: %#v", progress)
	}
}

func TestDecodeAppsServicePortSpecs(t *testing.T) {
	src := NewFNOSAppsSource("", "", nil)
	apps, err := src.decodeApps([]byte(`{"apps":[
		{"appname":"legacy","service_port":8080},
		{"appname":"mixed","service_port":8000,"service_port_spec":"${wizard_http_port}, 8443"}
	]}`), "")
	if err != nil {
		t.Fatal(err)
	}
	if len(apps) != 2 {
		t.Fatalf("got %d apps, want 2", len(apps))
	}
	if app := apps[0]; app.ServicePort != 8080 || app.ServicePortSpec != "" {
		t.Errorf("legacy entry: service port = %d, spec = %q", app.ServicePort, app.ServicePortSpec)
	}
	if app := apps[1]; app.ServicePort != 8000 || app.ServicePortSpec != "${wizard_http_port}, 8443" {
		t.Errorf("mixed entry: service port = %d, spec = %q", app.ServicePort, app.ServicePortSpec)
	}
}

func writeCatalogTestCache(t *testing.T, payload string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "catalog.json")
	if err := os.WriteFile(path, []byte(payload), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func stalledCatalogFetcher(t *testing.T) (catalogFetcher, *atomic.Int32) {
	t.Helper()
	var attempts atomic.Int32
	return catalogFetcher{
		client: catalogTestClient(t, func(w http.ResponseWriter, r *http.Request) {
			attempts.Add(1)
			w.(http.Flusher).Flush()
			<-r.Context().Done()
		}),
		attemptTimeout: time.Second,
		budget:         400 * time.Millisecond,
	}, &attempts
}

func catalogTestClient(t *testing.T, handler http.HandlerFunc) *http.Client {
	t.Helper()
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	endpoint, err := url.Parse(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	return &http.Client{Transport: testCatalogTransport{
		endpoint:  endpoint,
		transport: server.Client().Transport,
	}}
}

// Route every mirror through the test server while preserving its original host.
type testCatalogTransport struct {
	endpoint  *url.URL
	transport http.RoundTripper
}

func (tr testCatalogTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	local := req.Clone(req.Context())
	local.Host = req.URL.Host
	local.URL.Scheme = tr.endpoint.Scheme
	local.URL.Host = tr.endpoint.Host
	return tr.transport.RoundTrip(local)
}
