package platform

import (
	"errors"
	"fmt"
	"strings"
	"testing"
)

func TestRequiresPackageVerification(t *testing.T) {
	for version, want := range map[string]bool{"": true, "dev": true, "1.2.1201beta": true,
		"1.2.0203": false, "1.2.1201": false, "1.2.1202": true, "1.3.0": true, "2.0.0": true} {
		if RequiresPackageVerification(version) != want {
			t.Errorf("unexpected signature requirement for %q", version)
		}
	}
}

func TestWizardPreflightErrorExposesConfirmablePackageRisk(t *testing.T) {
	risk := PackageRisk{
		Fingerprint: strings.Repeat("a", 64),
		Status:      "unsigned",
		Reason:      "signature_missing",
		AppName:     "example",
		Version:     "1.2.3",
	}
	wizard := &AppWizard{RequiresPackageConfirmation: true, PackageRisk: &risk}
	err := fmt.Errorf("预检失败: %w", wizard.PreflightError())
	if !errors.Is(err, ErrPackageConfirmationRequired) {
		t.Fatal("preflight error lost the signature confirmation sentinel")
	}
	got := PackageRiskFromError(err)
	if got == nil || *got != risk {
		t.Fatal("preflight error lost the package risk")
	}
	if strings.Contains(err.Error(), risk.Fingerprint) {
		t.Error("preflight error string exposed a fingerprint")
	}
	if PackageRiskFromError((&AppWizard{RequiresPackageConfirmation: true}).PreflightError()) != nil {
		t.Error("manual confirmation error unexpectedly offers package risk")
	}
}

// 1.2.0203 is the build measured to destroy an app on update (error 10237).
func TestUpgradeUnsafeVersionsCoversMeasuredBuild(t *testing.T) {
	reason, found := upgradeUnsafeVersions["1.2.0203"]
	if !found {
		t.Fatal("fnOS 1.2.0203 must be listed as unsafe: updates there delete the app and its data")
	}
	if !strings.Contains(reason, "10237") {
		t.Errorf("reason %q should name the error code so users can match it to their logs", reason)
	}
	if !strings.Contains(reason, "删除") {
		t.Errorf("reason %q should state the data-loss risk plainly", reason)
	}
}

// A deny-list, not an allow-list: refusing every untested build would block
// updates on systems where they work today. Only confirmed-destructive builds
// are listed.
func TestUpgradeUnsafeVersionsIsNarrow(t *testing.T) {
	for _, v := range []string{"1.2.0204", "1.3.0", "0.9.9", ""} {
		if _, blocked := upgradeUnsafeVersions[v]; blocked {
			t.Errorf("version %q is blocked without having been measured as unsafe", v)
		}
	}
}
