package core

import (
	"bufio"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

type Manifest struct {
	AppName         string
	Version         string
	FpkVersion      string
	DisplayName     string
	Platform        string
	Maintainer      string
	MaintainerURL   string
	Distributor     string
	DistributorURL  string
	ServicePort     int
	ServicePortSpec string
	Description     string
	Source          string
	Checksum        string
}

const (
	manifestFieldWidth      = 16
	conversunDistributorTag = "conversun"
)

// ServicePortToken holds either a literal port or an exact wizard field name.
type ServicePortToken struct {
	Port        int
	WizardField string
}

var servicePortVariable = regexp.MustCompile(`^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$`)

// ParseServicePortSpec returns the primary port followed by secondary ports.
// It returns no tokens for an empty or invalid spec or the portless sentinel 0.
func ParseServicePortSpec(spec string) []ServicePortToken {
	var ports []ServicePortToken
	for part := range strings.SplitSeq(spec, ",") {
		part = strings.TrimSpace(part)
		if port, err := strconv.ParseUint(part, 10, 16); err == nil && port != 0 {
			ports = append(ports, ServicePortToken{Port: int(port)})
		} else if match := servicePortVariable.FindStringSubmatch(part); match != nil {
			ports = append(ports, ServicePortToken{WizardField: match[1]})
		} else {
			return nil
		}
	}
	return ports
}

func ParseManifest(path string) (*Manifest, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, fmt.Errorf("open manifest %q: %w", path, err)
	}
	defer f.Close()

	m := &Manifest{}
	scanner := bufio.NewScanner(f)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}

		key, value, ok := parseManifestLine(line)
		if !ok {
			continue
		}

		switch key {
		case "appname":
			m.AppName = value
		case "version":
			m.Version = value
		case "fpk_version":
			m.FpkVersion = value
		case "display_name":
			m.DisplayName = value
		case "platform":
			m.Platform = value
		case "maintainer":
			m.Maintainer = value
		case "maintainer_url":
			m.MaintainerURL = value
		case "distributor":
			m.Distributor = value
		case "distributor_url":
			m.DistributorURL = value
		case "service_port":
			m.ServicePort, m.ServicePortSpec = 0, ""
			if ports := ParseServicePortSpec(value); len(ports) > 0 {
				m.ServicePort, m.ServicePortSpec = ports[0].Port, value
			}
		case "desc":
			m.Description = value
		case "source":
			m.Source = value
		case "checksum":
			m.Checksum = value
		}
	}

	if err := scanner.Err(); err != nil {
		return nil, fmt.Errorf("scan manifest %q: %w", path, err)
	}

	return m, nil
}

// ScanInstalled reads the manifests of installed apps the store manages: our
// own packages plus the named third-party ones.
func ScanInstalled(appsDir string, thirdParty ...string) ([]Manifest, error) {
	entries, err := os.ReadDir(appsDir)
	if err != nil {
		return nil, fmt.Errorf("read apps dir %q: %w", appsDir, err)
	}

	apps := make([]Manifest, 0, len(entries))
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}

		manifestPath := filepath.Join(appsDir, entry.Name(), "manifest")
		m, parseErr := ParseManifest(manifestPath)
		if parseErr != nil {
			if errors.Is(parseErr, os.ErrNotExist) {
				continue
			}
			// A scan-wide failure used to flip the whole catalog to not-installed,
			// offering 安装 on apps the daemon had registered. Skip unreadable
			// manifests and oversized lines without affecting other installed apps
			// (conversun/fnos-apps#280 daidai-panel, #281 mihomo).
			log.Printf("manifest: skipping %s: %v", manifestPath, parseErr)
			continue
		}

		if m.Distributor != conversunDistributorTag && !slices.Contains(thirdParty, m.AppName) {
			continue
		}

		apps = append(apps, *m)
	}

	return apps, nil
}

func parseManifestLine(line string) (key, value string, ok bool) {
	if strings.HasPrefix(line, "#") {
		return "", "", false
	}

	if len(line) > manifestFieldWidth {
		left := line[:manifestFieldWidth]
		right := strings.TrimSpace(line[manifestFieldWidth:])
		if strings.HasPrefix(right, "=") {
			return strings.TrimSpace(left), unquote(strings.TrimSpace(strings.TrimPrefix(right, "="))), true
		}
	}

	parts := strings.SplitN(line, "=", 2)
	if len(parts) != 2 {
		return "", "", false
	}

	return strings.TrimSpace(parts[0]), unquote(strings.TrimSpace(parts[1])), true
}

func unquote(s string) string {
	if len(s) >= 2 {
		if (s[0] == '"' && s[len(s)-1] == '"') || (s[0] == '\'' && s[len(s)-1] == '\'') {
			return s[1 : len(s)-1]
		}
	}
	return s
}
