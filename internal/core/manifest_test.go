package core

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func writeManifest(t *testing.T, dir, appname, content string) {
	t.Helper()
	appDir := filepath.Join(dir, appname)
	if err := os.MkdirAll(appDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(appDir, "manifest"), []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

// One app with an unreadable manifest must not abort the whole local
// scan: a single bad file used to fail refreshRegistry, which made EVERY app
// look not-installed — the store then offered 安装 on apps the daemon knew
// were installed and dead-ended users on "已安装，请使用更新功能"
// (conversun/fnos-apps#280, #281).
func TestScanInstalledSkipsMalformedManifest(t *testing.T) {
	dir := t.TempDir()

	writeManifest(t, dir, "good-app", "appname         = good-app\ndistributor     = conversun\n")
	writeManifest(t, dir, "oversized", "appname = oversized\ndistributor = conversun\ndesc = "+strings.Repeat("x", 70*1024))
	writeManifest(t, dir, "foreign-app", "appname         = foreign\nservice_port    = ???\n")

	apps, err := ScanInstalled(dir)
	if err != nil {
		t.Fatalf("ScanInstalled failed on a malformed sibling manifest: %v", err)
	}
	if len(apps) != 1 || apps[0].AppName != "good-app" {
		t.Fatalf("ScanInstalled = %+v, want only good-app", apps)
	}
}

func TestScanInstalledServicePortSpecs(t *testing.T) {
	tests := []struct {
		name string
		line string
		port int
		spec string
	}{
		{name: "legacy", line: "8080", port: 8080, spec: "8080"},
		{name: "static", line: `"8080, 8443"`, port: 8080, spec: "8080, 8443"},
		{name: "variable", line: "${wizard_http_port}", spec: "${wizard_http_port}"},
		{name: "mixed", line: "${wizard_http_port},8443", spec: "${wizard_http_port},8443"},
		{name: "mixed literal primary", line: "8443,${wizard_http_port}", port: 8443, spec: "8443,${wizard_http_port}"},
		{name: "zero", line: "0"},
		{name: "empty"},
		{name: "invalid literal", line: "8080,65536"},
		{name: "invalid variable", line: "${wizard_http_port:-8080},8443"},
		{name: "empty token", line: "8080,,8443"},
	}
	dir := t.TempDir()
	for _, tc := range tests {
		writeManifest(t, dir, tc.name, "appname = "+tc.name+"\ndistributor = conversun\nversion = 1.2.3\nservice_port = "+tc.line+"\n")
	}
	apps, err := ScanInstalled(dir)
	if err != nil {
		t.Fatal(err)
	}
	byName := make(map[string]Manifest, len(apps))
	for _, app := range apps {
		byName[app.AppName] = app
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			app, found := byName[tc.name]
			if !found || app.Version != "1.2.3" {
				t.Fatalf("manifest missing or incomplete: %+v", app)
			}
			if app.ServicePort != tc.port || app.ServicePortSpec != tc.spec {
				t.Errorf("service port = %d, spec = %q; want %d, %q", app.ServicePort, app.ServicePortSpec, tc.port, tc.spec)
			}
		})
	}
}

// Foreign apps' manifests are parsed then filtered by distributor; a foreign
// app whose manifest PARSES fine but is missing entirely (directory with no
// manifest) is skipped silently.
func TestScanInstalledSkipsMissingManifest(t *testing.T) {
	dir := t.TempDir()
	writeManifest(t, dir, "ours", "appname         = ours\ndistributor     = conversun\n")
	if err := os.MkdirAll(filepath.Join(dir, "no-manifest-app"), 0o755); err != nil {
		t.Fatal(err)
	}

	apps, err := ScanInstalled(dir)
	if err != nil {
		t.Fatalf("ScanInstalled: %v", err)
	}
	if len(apps) != 1 || apps[0].AppName != "ours" {
		t.Fatalf("ScanInstalled = %+v, want only ours", apps)
	}
}

func TestScanInstalledIncludesNamedThirdPartyApps(t *testing.T) {
	dir := t.TempDir()
	for _, name := range []string{"listed", "unlisted"} {
		if err := os.MkdirAll(filepath.Join(dir, name), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, name, "manifest"), []byte("appname="+name+"\nversion=1\n"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	apps, err := ScanInstalled(dir, "listed")
	if err != nil || len(apps) != 1 || apps[0].AppName != "listed" {
		t.Fatalf("got %+v, %v", apps, err)
	}
}
