//go:build linux

package platform

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/http/httptrace"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

// The fnOS app-center daemon exposes its own HTTP API over a unix socket. This
// is the channel the web UI uses, and it is the ONLY way to upgrade an app
// without destroying it.
//
// Why this exists: `appcenter-cli` offers no data-preserving upgrade. Its
// `install-local` implements an upgrade as uninstall-then-reinstall, and on
// fnOS 1.2.0203 the reinstall always fails with error 10237 — measured twice on
// a live box, taking the app AND its @appdata with it
// (conversun/fnos-apps#189). The daemon, meanwhile, has a proper upgrade
// subsystem (Operation.Upgrade with Prepare/Restore/ActivateUpgradeRollback)
// that the CLI simply never exposes.
//
// Verified end-to-end on fnOS 1.2.0203: beszel 0.18.7-r1 -> r2 with a canary
// file in @appdata surviving byte-identical, and the daemon logging
// class=upgrade rather than a uninstall/install pair.
//
// This is a var, not a const, solely so tests can point the client at a fake
// daemon on a temp socket. Production code MUST NOT reassign it.
var daemonSocket = "/var/run/com.trim.app.center.sock"

// Daemon routes, measured. nginx proxies the browser's /app-center/* here
// unchanged, but these internal /rpc/v1 routes need no session token.
const (
	routeDownloadTask   = "/rpc/v1/download/task"
	routeDownloadStatus = "/rpc/v1/download/status"
	routeUpdateInfo     = "/rpc/v1/update/info"
	routeUpdateTask     = "/rpc/v1/update/task"
	routeInstallInfo    = "/rpc/v1/install/info"
	routeInstallTask    = "/rpc/v1/install/task"
	routeUninstallTask  = "/rpc/v1/uninstall/task"
	routeCommonStatus   = "/rpc/v1/common/status"
)

// Daemon status codes observed on the staging/task polls.
const (
	daemonStatusRunning = 1
	daemonStatusSuccess = 2
	daemonStatusFailed  = 3
	daemonStatusError   = -1
	// daemonStatusUnknownTask is what /rpc/v1/common/status answers for a taskId
	// the daemon does not know: code 0 (so not an error envelope) with status 5.
	// Measured on 1.2.0505. A task the daemon has reaped and a task lost to a
	// daemon restart are indistinguishable here, so this NEVER proves failure.
	daemonStatusUnknownTask = 5
)

// rpcEnvelope is the daemon's uniform response shape.
type rpcEnvelope struct {
	Code int             `json:"code"`
	Msg  string          `json:"msg"`
	Data json.RawMessage `json:"data"`
}

// newDaemonClient dials the unix socket. The store runs as root on the same
// box, so no authentication is involved.
func newDaemonClient(timeout time.Duration) *http.Client {
	return &http.Client{
		Timeout: timeout,
		Transport: &http.Transport{
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				var d net.Dialer
				return d.DialContext(ctx, "unix", daemonSocket)
			},
		},
	}
}

// daemonCall posts a JSON body and decodes data into out.
//
// A non-zero code is ALWAYS a failure. The daemon returns HTTP 200 with an
// error code in the body, so ignoring it would repeat the exact mistake that
// made appcenter-cli's exit status meaningless.
func daemonCall(ctx context.Context, path string, body any, out any) error {
	payload, err := json.Marshal(body)
	if err != nil {
		return fmt.Errorf("encode %s request: %w", path, err)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://localhost"+path, bytes.NewReader(payload))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")

	var connected bool
	req = req.WithContext(httptrace.WithClientTrace(req.Context(), &httptrace.ClientTrace{
		GotConn: func(httptrace.GotConnInfo) { connected = true },
	}))

	resp, err := newDaemonClient(60 * time.Second).Do(req)
	if err != nil {
		// Distinguish "provably never sent" from "may already have been acted
		// on". Without a connection no byte reached the daemon, so a caller may
		// safely fall back or retry. Once connected, a timeout or reset says
		// nothing about whether the daemon received and executed the request —
		// treating that as a plain failure is how a mutation gets run twice.
		if !connected {
			return fmt.Errorf("%w (%s): %v", ErrDaemonUnreachable, path, err)
		}
		return fmt.Errorf("%w (%s): %v", ErrDaemonAmbiguous, path, err)
	}
	defer resp.Body.Close()

	var env rpcEnvelope
	if err := json.NewDecoder(resp.Body).Decode(&env); err != nil {
		return fmt.Errorf("decode %s response: %w", path, err)
	}
	switch env.Code {
	case 0:
	case daemonCodePackageConfirmation:
		return ErrPackageConfirmationRequired
	default:
		return &DaemonError{Path: path, Code: env.Code, Msg: redactPackageFingerprint(env.Msg), data: env.Data}
	}
	if out != nil && len(env.Data) > 0 {
		if err := json.Unmarshal(env.Data, out); err != nil {
			return fmt.Errorf("decode %s data: %w", path, err)
		}
	}
	return nil
}

// ErrDaemonUnreachable marks a call that provably never reached the daemon:
// the unix socket could not be dialed, so no byte was written and no state can
// have changed. This is the ONLY transport failure after which a caller may
// safely take a different mutating path.
var ErrDaemonUnreachable = errors.New("app center daemon unreachable")

// ErrDaemonAmbiguous marks a call that reached the daemon but whose outcome is
// unknown — a timeout or reset after the connection was established. The
// daemon may have received the request and acted on it, so a mutation MUST NOT
// be retried or rerouted on this error.
var ErrDaemonAmbiguous = errors.New("app center 请求结果未知")

// DaemonError carries the daemon's own error code so callers can react to
// known ones (e.g. 19000 = a required wizard field is missing).
type DaemonError struct {
	Path string
	Code int
	Msg  string

	// data is the payload sent alongside the code. A failed task reports its
	// terminal status and script output here.
	data json.RawMessage
}

func (e *DaemonError) Error() string {
	if e.Msg != "" {
		return fmt.Sprintf("app center 返回错误 %d: %s", e.Code, e.Msg)
	}
	return fmt.Sprintf("app center 返回错误 %d (%s)", e.Code, e.Path)
}

// Daemon error codes worth naming.
const (
	daemonCodeValidation          = 10030 // malformed request
	daemonCodeTransientTimeout    = 10050 // daemon-internal timeout, e.g. "failed to get volume info: TRPC read timeout" — the next poll typically succeeds
	daemonCodePackageMissing      = 10100 // package not staged
	daemonCodePackageConfirmation = 10900 // package signature confirmation rejected or required
	daemonCodeWizardRequired      = 19000 // a required wizard field was not supplied
)

// maxConsecutiveTransientPolls bounds how many transient status-poll errors
// StageFpk rides out before giving up, so a genuinely sick daemon still fails
// fast instead of spinning until the staging deadline.
const maxConsecutiveTransientPolls = 5

// StagedPackage describes an fpk the daemon has unpacked and identified.
type StagedPackage struct {
	AppName     string `json:"appName"`
	Version     string `json:"version"`
	Name        string `json:"name"`
	PackageType string `json:"packageType"`
	Installed   bool   `json:"installed"`
	Path        string `json:"path"`
}

type stageStatus struct {
	Status      int     `json:"status"`
	Message     string  `json:"message"`
	Progress    float64 `json:"progress"`
	PackageType string  `json:"packageType"`
	Path        string  `json:"path"`
	AppName     string  `json:"appName"`
	Version     string  `json:"version"`
	Name        string  `json:"name"`
	Installed   bool    `json:"installed"`
}

// StageFpk hands a local fpk to the daemon, which unpacks and identifies it.
// Both install and upgrade require this first: without it the info calls
// answer 10100 (package not found).
func (a *LinuxAppCenter) StageFpk(ctx context.Context, fpkPath string) (*StagedPackage, error) {
	var task struct {
		DownloadTaskID string `json:"downloadTaskId"`
	}
	err := daemonCall(ctx, routeDownloadTask, map[string]any{
		"packageSourceType": "file",
		"path":              fpkPath,
	}, &task)
	if err != nil {
		return nil, fmt.Errorf("暂存安装包失败: %w", err)
	}
	if task.DownloadTaskID == "" {
		return nil, fmt.Errorf("暂存安装包失败: app center 未返回任务 ID")
	}

	// Staging is fast (sub-second on a 12 MB fpk) but poll generously; a slow
	// volume should not look like a failure.
	deadline := time.Now().Add(3 * time.Minute)
	transientFailures := 0
	// Most packages stage well within a second, and the user is waiting.
	pollDelay := 100 * time.Millisecond
	for time.Now().Before(deadline) {
		var st stageStatus
		err := daemonCall(ctx, routeDownloadStatus, map[string]any{
			"downloadTaskId": task.DownloadTaskID,
		}, &st)
		if err != nil {
			// A transient blip (10050 / TRPC timeout) must not kill the
			// whole install — tolerate a bounded number in a row
			// (conversun/fnos-apps#247). Any other daemon error aborts
			// immediately, exactly as before.
			if !isTransientStagePollError(err) {
				return nil, fmt.Errorf("查询暂存状态失败: %w", err)
			}
			transientFailures++
			if transientFailures >= maxConsecutiveTransientPolls {
				return nil, fmt.Errorf("查询暂存状态失败: %w（已连续 %d 次瞬时错误，放弃）", err, transientFailures)
			}
			select {
			case <-ctx.Done():
				return nil, ctx.Err()
			case <-time.After(time.Second):
			}
			continue
		}
		transientFailures = 0
		if st.Status == daemonStatusSuccess {
			if st.AppName == "" || st.Version == "" {
				return nil, fmt.Errorf("暂存完成但 app center 未能识别安装包内容")
			}
			return &StagedPackage{
				AppName: st.AppName, Version: st.Version, Name: st.Name,
				PackageType: st.PackageType, Installed: st.Installed, Path: st.Path,
			}, nil
		}
		if st.Status != daemonStatusRunning {
			return nil, fmt.Errorf("暂存安装包失败: 状态 %d %s", st.Status, redactPackageFingerprint(st.Message))
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(pollDelay):
		}
		pollDelay = min(pollDelay*2, time.Second)
	}
	return nil, fmt.Errorf("暂存安装包超时")
}

// isTransientStagePollError reports whether a staging-status poll failure is a
// daemon-internal blip worth retrying: code 10050 (failed to get volume info),
// or any error whose message carries a TRPC/transport timeout. Every other
// daemon error is a refusal and must abort staging immediately.
func isTransientStagePollError(err error) bool {
	var de *DaemonError
	if errors.As(err, &de) && de.Code == daemonCodeTransientTimeout {
		return true
	}
	msg := err.Error()
	return strings.Contains(msg, "TRPC read timeout") || strings.Contains(msg, "timeout")
}

// wizardInfo is the subset of the info response we act on. It also carries the
// form definition the app declares, which is what the native App Center renders.
type wizardInfo struct {
	AppName           string          `json:"appName"`
	Version           string          `json:"version"`
	Name              string          `json:"name"`
	InstallType       string          `json:"installType"`
	InstalledType     string          `json:"installedType"`
	InstalledVolumeID *int            `json:"installedVolumeID"`
	HasWizard         bool            `json:"hasWizard"`
	WizardContent     json.RawMessage `json:"wizardContent"`
	Docker            bool            `json:"docker"`
}

type packageDependency struct {
	AppName     string `json:"appName"`
	IsInstalled *bool  `json:"isInstalled"`
	IsMatch     *bool  `json:"isMatch"`
}

type infoResponse struct {
	WizardInfo *wizardInfo `json:"wizardInfo"`
	Constraint struct {
		SystemVersionMatch *bool               `json:"isSystemVersionMatch"`
		OSMinVersion       string              `json:"osMinVersion"`
		OSMaxVersion       string              `json:"osMaxVersion"`
		DependencyApps     []packageDependency `json:"dependencyApps"`
	} `json:"constraint"`
	// Observed on fnOS 1.2.1202. Older daemons omit packageVerification.
	PackageVerification json.RawMessage `json:"packageVerification"`
}

func stagedPackageInfo(ctx context.Context, staged *StagedPackage) (infoResponse, error) {
	route, versionKey := routeInstallInfo, "version"
	if staged.Installed {
		// The install route rejects already-installed apps.
		route, versionKey = routeUpdateInfo, "updateVersion"
	}
	var info infoResponse
	err := daemonCall(ctx, route, map[string]any{
		"appName":     staged.AppName,
		versionKey:    staged.Version,
		"packageType": staged.PackageType,
		"language":    "zh-CN",
	}, &info)
	if err == nil && info.WizardInfo == nil {
		err = errors.New("app center 未返回有效的安装包信息")
	}
	return info, err
}

func (info infoResponse) constraintError() error {
	if constraint := info.Constraint; constraint.SystemVersionMatch != nil && !*constraint.SystemVersionMatch {
		message := "当前 fnOS 版本与此安装包不兼容"
		switch min, max := constraint.OSMinVersion, constraint.OSMaxVersion; {
		case min != "" && max != "":
			message += fmt.Sprintf("（支持 %s 至 %s）", min, max)
		case min != "":
			message += fmt.Sprintf("（最低要求 %s）", min)
		case max != "":
			message += fmt.Sprintf("（最高支持 %s）", max)
		}
		return errors.New(message + "。请选择与当前系统兼容的安装包，或更新 fnOS 后重试")
	}

	return dependencyPreflightError(info.Constraint.DependencyApps)
}

const packageFingerprintLength = 64

var packageFingerprintPattern = regexp.MustCompile(`[0-9a-f]{64}`)

func redactPackageFingerprint(message string) string {
	return packageFingerprintPattern.ReplaceAllString(message, "[已隐藏]")
}

func (info infoResponse) signatureConfirmation(staged *StagedPackage, confirmation packageConfirmation) (string, error) {
	var verification struct {
		RequiresConfirmation *bool  `json:"requiresConfirmation"`
		Status               string `json:"status"`
		Reason               string `json:"reason"`
		Fingerprint          string `json:"fingerprint"`
	}
	if err := json.Unmarshal(info.PackageVerification, &verification); err != nil || verification.RequiresConfirmation == nil {
		return "", ErrPackageConfirmationRequired
	}
	if verification.Status == "verified" && !*verification.RequiresConfirmation &&
		verification.Reason != "signature_missing" && confirmation.fingerprint == "" {
		return "", nil
	}
	if verification.Status != "unsigned" {
		return "", ErrPackageConfirmationRequired
	}
	if !*verification.RequiresConfirmation || verification.Reason != "signature_missing" ||
		len(verification.Fingerprint) != packageFingerprintLength || !packageFingerprintPattern.MatchString(verification.Fingerprint) {
		return "", fmt.Errorf("安装包未签名：%w", ErrPackageConfirmationRequired)
	}
	if verification.Fingerprint == confirmation.fingerprint {
		return verification.Fingerprint, nil
	}
	return "", &packageRiskError{risk: PackageRisk{
		Fingerprint: verification.Fingerprint,
		Status:      verification.Status,
		Reason:      verification.Reason,
		AppName:     staged.AppName,
		Version:     staged.Version,
	}}
}

var dependencyAppNamePattern = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$`)

func dependencyPreflightError(dependencies []packageDependency) error {
	const maxDetails = 3
	var details []string
	blocked := 0
	for _, dep := range dependencies {
		var reason string
		switch {
		case dep.IsInstalled != nil && !*dep.IsInstalled:
			reason = "缺少应用"
		case dep.IsMatch != nil && !*dep.IsMatch:
			reason = "版本不兼容"
		default:
			continue
		}
		blocked++
		if len(details) < maxDetails && dependencyAppNamePattern.MatchString(dep.AppName) {
			details = append(details, dep.AppName+"（"+reason+"）")
		}
	}
	if blocked == 0 {
		return nil
	}

	message := "安装包的应用依赖未满足"
	if len(details) > 0 {
		message += "：" + strings.Join(details, "、")
		if blocked > len(details) {
			message += fmt.Sprintf("，另有 %d 项", blocked-len(details))
		}
	}
	return errors.New(message + "。请在系统应用中心安装缺少的依赖，或将依赖更新到兼容版本后重试")
}

func (a *LinuxAppCenter) packageInstallType(w wizardInfo, appname string, installed bool) (string, error) {
	switch w.InstallType {
	case "", "root", "volume":
	default:
		return "", fmt.Errorf("%s 的安装类型不受支持。请在系统应用中心检查安装包", appname)
	}
	if !installed {
		return w.InstallType, nil
	}
	installedType := w.InstalledType
	if installedType == "" {
		if w.InstallType == "" {
			return "", nil
		}
		volumes, err := a.ListVolumes()
		if err == nil {
			installedType = installedAppType(filepath.Join("/var/apps", appname), "/usr/local/apps/@appcenter", volumes)
		}
		if installedType == "" {
			return "", fmt.Errorf("无法确定 %s 当前的安装类型，已中止升级以保护现有数据。请在系统应用中心检查更新", appname)
		}
	}
	switch installedType {
	case "root", "volume":
	default:
		return "", fmt.Errorf("%s 当前的安装类型不受支持。请在系统应用中心检查更新", appname)
	}
	if w.InstallType != "" && installedType != w.InstallType {
		return "", fmt.Errorf("%s 的更新需要在系统目录和存储卷之间迁移。请在系统应用中心检查更新，以保护现有数据", appname)
	}
	return installedType, nil
}

type packagePreflightResult struct {
	installType           string
	dataVolume            int
	signatureConfirmation string
}

// packagePreflight validates the staged package and resolves the data volume
// that an update must preserve. The caller supplies the volume for a fresh install.
func (a *LinuxAppCenter) packagePreflight(ctx context.Context, staged *StagedPackage, info infoResponse) (result packagePreflightResult, err error) {
	confirmation, hasConfirmation := ctx.Value(packageConfirmationKey{}).(packageConfirmation)
	w := info.WizardInfo
	if (hasConfirmation && confirmation.appName != staged.AppName) || (w.AppName != "" && w.AppName != staged.AppName) {
		return result, errors.New("安装包与请求的应用不一致，已中止操作")
	}
	if err := info.constraintError(); err != nil {
		return result, err
	}
	result.installType, err = a.packageInstallType(*w, staged.AppName, staged.Installed)
	if err != nil {
		return result, err
	}
	if staged.Installed {
		result.dataVolume, err = a.upgradeDataVolume(staged.AppName, result.installType, w.InstalledVolumeID)
		if err != nil {
			return result, err
		}
	}
	if len(info.PackageVerification) == 0 {
		if confirmation.fingerprint != "" || RequiresPackageVerification(a.platformVersion()) {
			return result, ErrPackageConfirmationRequired
		}
		return result, nil
	}
	result.signatureConfirmation, err = info.signatureConfirmation(staged, confirmation)
	return result, err
}

func (a *LinuxAppCenter) upgradeDataVolume(appName, installType string, installedVolumeID *int) (int, error) {
	// A positive ID on an installed root app is its data-volume association.
	// An explicit zero means the daemon reported the system volume, so recover
	// the data association from the existing app's on-disk layout.
	if installedVolumeID != nil {
		switch id := *installedVolumeID; {
		case id > 0:
			return id, nil
		case id == 0 && installType == "root":
			volume, found, err := a.AppInstallVolume(appName)
			if err == nil && found && volume > 0 {
				return volume, nil
			}
		}
	}
	return 0, fmt.Errorf("无法确定 %s 当前的数据存储卷，已中止升级以保护现有数据。请检查原存储卷是否已挂载，或在系统应用中心检查更新", appName)
}

func (result packagePreflightResult) systemParameters() map[string]any {
	installVolume := result.dataVolume
	if result.installType == "root" {
		installVolume = 0
	}
	parameters := map[string]any{
		"agreedToProtocol": true,
		"installVolumeID":  installVolume,
		"dataVolumeId":     result.dataVolume,
		"immediateStart":   false,
	}
	if result.signatureConfirmation != "" {
		parameters["signatureConfirmation"] = result.signatureConfirmation
	}
	return parameters
}

// UpgradeFpk upgrades an ALREADY-INSTALLED app in place, preserving its data.
//
// This is the whole point of the RPC channel: it drives the daemon's upgrade
// operation (which stops the app, swaps the payload and keeps @appdata) instead
// of install-local's uninstall-then-reinstall.
func (a *LinuxAppCenter) UpgradeFpk(ctx context.Context, fpkPath string, params []WizardParam) error {
	staged, err := a.StageFpk(ctx, fpkPath)
	if err != nil {
		return err
	}
	if !staged.Installed {
		removeStagedPackage(staged.Path)
		return fmt.Errorf("%s 尚未安装，无法执行升级", staged.AppName)
	}

	info, err := stagedPackageInfo(ctx, staged)
	if err != nil {
		removeStagedPackage(staged.Path)
		return fmt.Errorf("升级前检查失败: %w", err)
	}
	preflight, err := a.packagePreflight(ctx, staged, info)
	if err != nil {
		removeStagedPackage(staged.Path)
		return err
	}

	if params == nil {
		params = []WizardParam{}
	}
	var task struct {
		TaskID string `json:"taskId"`
	}
	if err := daemonCall(ctx, routeUpdateTask, map[string]any{
		"appName":          staged.AppName,
		"updateVersion":    staged.Version,
		"packageType":      staged.PackageType,
		"systemParameters": preflight.systemParameters(),
		"customParameters": params,
		"language":         "zh-CN",
	}, &task); err != nil {
		if errors.Is(err, ErrPackageConfirmationRequired) {
			removeStagedPackage(staged.Path)
		}
		return fmt.Errorf("升级失败: %w", err)
	}
	if err := a.waitTask(ctx, task.TaskID, "升级", a.verifyAppAtVersion(staged.AppName, staged.Version)); err != nil {
		if errors.Is(err, ErrPackageConfirmationRequired) {
			removeStagedPackage(staged.Path)
		}
		return err
	}
	// Reap the daemon's unpacked copy only once the task is DEFINITIVELY done.
	// On a failed or unknown outcome the task may still be live and reading it.
	removeStagedPackage(staged.Path)
	return nil
}

// submitUninstall asks the daemon to uninstall an app and returns the task ID.
//
// This replaces `appcenter-cli uninstall`, whose pre-flight issues
// GET /rpc/v1/uninstall/info against a daemon that only serves POST, so the
// CLI aborts 100% of the time on fnOS 1.2.0203 (conversun/fnos-apps#265).
// wizard_delete_data is pinned to "false" — what the native Web UI sends — so
// the app's @appdata always survives an in-store uninstall.
func (a *LinuxAppCenter) submitUninstall(ctx context.Context, appname string) (string, error) {
	var task struct {
		TaskID string `json:"taskId"`
	}
	err := daemonCall(ctx, routeUninstallTask, map[string]any{
		"appname":            appname,
		"wizard_delete_data": "false",
	}, &task)
	if err != nil {
		return "", err
	}
	return task.TaskID, nil
}

type taskStatus struct {
	Status     int      `json:"status"`
	Message    string   `json:"message"`
	Progress   *float64 `json:"progress"`
	OutputText string   `json:"outputText"`
}

// ErrTaskOutcomeUnknown marks a daemon task whose result could not be
// observed: the daemon no longer knows the task ID, polling was cut off, or no
// terminal state was reached in time. The mutation may well have SUCCEEDED, so
// this must never be reported as a plain failure and must never trigger an
// automatic retry. Callers resolve it by checking on-disk postconditions.
var ErrTaskOutcomeUnknown = errors.New("无法确认操作结果")

// taskPollOutageBudget bounds how long waitTask tolerates being unable to
// observe a task. Status polls are read-only, so retrying them is always safe;
// the daemon emits transient failures (code 10050 / TRPC read timeout) under
// load and is restarted outright by fnOS system updates. A consecutive-failure
// count would be the wrong unit here — the poll interval, not the number of
// failures, decides how much real downtime gets covered.
const taskPollOutageBudget = 90 * time.Second

// taskPollInterval paces both the happy path and the outage retry.
const taskPollInterval = 2 * time.Second

// sleepCtx waits for d unless ctx is done first.
func sleepCtx(ctx context.Context, d time.Duration) error {
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-time.After(d):
		return nil
	}
}

// taskVerifier settles an unobservable task outcome by inspecting the
// daemon's authoritative final state (the installed list `appcenter-cli list`
// reports). ok means the operation's postcondition holds and the task may
// be treated as completed; detail carries the evidence either way.
type taskVerifier func() (ok bool, detail string)

// verifyAppRegistered confirms an install: the app appears in the installed list.
func (a *LinuxAppCenter) verifyAppRegistered(appname string) taskVerifier {
	return func() (bool, string) {
		apps, err := a.List()
		if err != nil {
			return false, "无法查询已装列表"
		}
		for _, app := range apps {
			if app.AppName == appname {
				return true, appname + " 已注册（" + app.Version + "）"
			}
		}
		return false, "已装列表中没有 " + appname
	}
}

// verifyAppAtVersion confirms an upgrade: the app is registered at the target
// version. Revision suffixes are trimmed on both sides: the daemon's list
// reports the manifest version while staging reports fpk_version, and the two
// diverge by -rN on re-releases.
func (a *LinuxAppCenter) verifyAppAtVersion(appname, version string) taskVerifier {
	return func() (bool, string) {
		apps, err := a.List()
		if err != nil {
			return false, "无法查询已装列表"
		}
		want := TrimRevisionSuffix(version)
		for _, app := range apps {
			if app.AppName == appname {
				if TrimRevisionSuffix(app.Version) == want {
					return true, appname + " 已是 " + app.Version
				}
				return false, appname + " 当前为 " + app.Version + "（目标 " + version + "）"
			}
		}
		return false, "已装列表中没有 " + appname
	}
}

// verifyAppAbsent confirms an uninstall: the app no longer appears in the
// installed list.
func (a *LinuxAppCenter) verifyAppAbsent(appname string) taskVerifier {
	return func() (bool, string) {
		apps, err := a.List()
		if err != nil {
			return false, "无法查询已装列表"
		}
		for _, app := range apps {
			if app.AppName == appname {
				return false, appname + " 仍在已装列表（" + app.Version + "）"
			}
		}
		return true, appname + " 已不在已装列表"
	}
}

// waitTask polls a daemon task to completion.
//
// It deliberately distinguishes three outcomes: success, definite failure, and
// ErrTaskOutcomeUnknown. Losing sight of a task is NOT the same as the task
// failing — the daemon keeps working after we stop watching — and conflating
// them is what turns a completed upgrade into a user-visible error plus a
// retry that mutates the same app a second time.
//
// When the daemon no longer knows a task but a verify postcondition is
// supplied, the daemon's authoritative final state settles the question
// instead of guessing: confirmed → success; contradicted → still unknown,
// now with evidence (issue #301).
func (a *LinuxAppCenter) waitTask(ctx context.Context, taskID, what string, verify taskVerifier) error {
	if taskID == "" {
		return fmt.Errorf("%s失败: app center 未返回任务 ID", what)
	}
	deadline := time.Now().Add(15 * time.Minute)
	var outageStart time.Time
	var sawRunning bool
	var lastRunningProgress *float64
	for time.Now().Before(deadline) {
		var st taskStatus
		err := daemonCall(ctx, routeCommonStatus, map[string]any{"taskId": taskID}, &st)
		if err != nil {
			if errors.Is(err, ErrPackageConfirmationRequired) {
				return err
			}
			if failure := failedTaskError(err, what); failure != nil {
				return failure
			}
			if ctx.Err() != nil {
				return fmt.Errorf("%w: %s过程中断开了与 app center 的连接", ErrTaskOutcomeUnknown, what)
			}
			// Failing to READ the status says nothing about the task, so ride
			// out a bounded outage rather than report a failure the daemon
			// never had. StageFpk already does this for its own poll; the task
			// poll covers far more time and needs it more.
			if outageStart.IsZero() {
				outageStart = time.Now()
			}
			if time.Since(outageStart) > taskPollOutageBudget {
				return fmt.Errorf("%w: 已连续 %s 无法查询%s状态 (%v)", ErrTaskOutcomeUnknown, taskPollOutageBudget, what, err)
			}
			if sleepErr := sleepCtx(ctx, taskPollInterval); sleepErr != nil {
				return fmt.Errorf("%w: %s过程中断开了与 app center 的连接", ErrTaskOutcomeUnknown, what)
			}
			continue
		}
		outageStart = time.Time{}

		switch st.Status {
		case daemonStatusSuccess:
			return nil
		case daemonCodePackageConfirmation:
			return ErrPackageConfirmationRequired
		case daemonStatusRunning:
			sawRunning = true
			lastRunningProgress = st.Progress
		case daemonStatusUnknownTask:
			// The daemon has no record of this task. Reaped after completing, or
			// lost to a restart — indistinguishable from the poll alone. The
			// installed list is the daemon's authoritative final state, so when a
			// postcondition is available it settles the question with evidence
			// instead of an unconditional "结果未知" (issue #301).
			var evidence string
			if verify != nil {
				var ok bool
				ok, evidence = verify()
				if ok {
					log.Printf("waitTask: %s task %s unknown to daemon; final state confirms completion: %s", what,
						redactPackageFingerprint(taskID), redactPackageFingerprint(evidence))
					return nil
				}
			}
			detail := fmt.Sprintf("任务 ID %q，最近轮询状态码 %d", redactPackageFingerprint(taskID), st.Status)
			switch {
			case lastRunningProgress != nil:
				detail += fmt.Sprintf("，最近一次运行进度 %g", *lastRunningProgress)
			case sawRunning:
				detail += "，曾收到运行状态但未提供进度"
			default:
				detail += "，未收到运行状态"
			}
			log.Printf("waitTask: %s任务结果无法确认（%s）", what, detail)
			if evidence != "" {
				detail += "，已装列表核对结果：" + redactPackageFingerprint(evidence)
			}
			return fmt.Errorf("%w: app center 已不再持有该%s任务（%s）", ErrTaskOutcomeUnknown, what, detail)
		default:
			detail := st.Message
			if detail == "" {
				detail = st.OutputText
			}
			return fmt.Errorf("%s失败: 状态 %d %s", what, st.Status, redactPackageFingerprint(detail))
		}
		if err := sleepCtx(ctx, taskPollInterval); err != nil {
			return fmt.Errorf("%w: %s过程中断开了与 app center 的连接", ErrTaskOutcomeUnknown, what)
		}
	}
	return fmt.Errorf("%w: %s超过 15 分钟仍未结束", ErrTaskOutcomeUnknown, what)
}

// failedTaskError recognises a task the daemon reports as failed through an
// error envelope, e.g. an install hook exiting non-zero on fnOS 1.2.1202:
//
//	{"code":10237,"msg":"","data":{"status":3,"outputText":"..."}}
//
// The daemon drops the task about 30 seconds later and answers status 5, so
// treating this as an unreadable poll loses the reason and reports an unknown
// outcome instead. It returns nil when err is not a terminal task failure.
func failedTaskError(err error, what string) error {
	var de *DaemonError
	if !errors.As(err, &de) || len(de.data) == 0 {
		return nil
	}
	var st taskStatus
	if json.Unmarshal(de.data, &st) != nil {
		return nil
	}
	if st.Status != daemonStatusFailed && st.Status != daemonStatusError {
		return nil
	}
	for _, detail := range []string{st.OutputText, st.Message, de.Msg, taskFailureHints[de.Code]} {
		if detail = strings.TrimSpace(detail); detail != "" {
			return fmt.Errorf("%s失败: %s（app center 错误码 %d）", what, redactPackageFingerprint(detail), de.Code)
		}
	}
	return fmt.Errorf("%s失败: app center 错误码 %d", what, de.Code)
}

// taskFailureHints explains failures the daemon reports without any text. Each
// meaning was read from trim_app_center's own error log on fnOS 1.2.1202.
var taskFailureHints = map[int]string{
	10233: "复制应用文件失败，请检查安装卷的剩余空间",
	10237: "安装前的准备脚本执行失败",
	10238: "安装后的配置脚本执行失败",
	10266: "拉取 Docker 镜像或创建容器失败，请检查网络、Docker 镜像加速和剩余空间后重试",
}

// removeStagedPackage deletes the daemon's unpacked copy of a package.
//
// The daemon never reaps these. A box with a handful of installs had
// accumulated 165 MB of them, including two full copies belonging to an app
// that had since been uninstalled — and because FetchWizard stages too, merely
// PREVIEWING an install wizard and cancelling leaves one behind.
//
// This runs as root, so an unexpected path is left alone rather than removed:
// only an absolute `.../appcenter-downloads/<something>-tpk` is touched.
func removeStagedPackage(p string) {
	if p == "" {
		return
	}
	clean := filepath.Clean(p)
	if !filepath.IsAbs(clean) ||
		!strings.HasSuffix(clean, stagedDirSuffix) ||
		filepath.Base(filepath.Dir(clean)) != stagedDirParent {
		log.Printf("removeStagedPackage: refusing to remove unexpected path %q", redactPackageFingerprint(p))
		return
	}
	if err := os.RemoveAll(clean); err != nil {
		log.Printf("removeStagedPackage: %s: %s", redactPackageFingerprint(clean), redactPackageFingerprint(err.Error()))
	}
}

// Shape of the daemon's staging area, e.g.
// /vol1/appcenter-downloads/openlist-4.2.5-tpk
const (
	stagedDirParent = "appcenter-downloads"
	stagedDirSuffix = "-tpk"
)

// DaemonUpgradeAvailable reports whether the daemon's upgrade channel is
// usable, so the store can prefer it and fall back to refusing rather than
// assuming either outcome from the fnOS version string alone.
func (a *LinuxAppCenter) DaemonUpgradeAvailable() bool {
	if _, err := net.DialTimeout("unix", daemonSocket, 2*time.Second); err != nil {
		return false
	}
	// An empty body must be REJECTED by a route that exists (validation error),
	// and produce a transport/404-shaped failure when it does not.
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	err := daemonCall(ctx, routeUpdateInfo, map[string]any{}, nil)
	var de *DaemonError
	if errors.As(err, &de) {
		return de.Code == daemonCodeValidation
	}
	return false
}

// DaemonInstallAvailable reports whether the daemon's INSTALL channel is
// reachable.
//
// Deliberately separate from DaemonUpgradeAvailable: they probe different
// routes, and conflating them means any change to the UPDATE probe silently
// reroutes fresh installs onto install-local — the destructive path — without
// anything about installs having actually broken.
func (a *LinuxAppCenter) DaemonInstallAvailable() bool {
	if _, err := net.DialTimeout("unix", daemonSocket, 2*time.Second); err != nil {
		return false
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	// Measured on 1.2.0505: an empty body yields 10030 on a route that exists,
	// while a missing route answers a plain-text 404 that fails JSON decoding
	// and therefore never produces a DaemonError.
	err := daemonCall(ctx, routeInstallInfo, map[string]any{}, nil)
	var de *DaemonError
	if errors.As(err, &de) {
		return de.Code == daemonCodeValidation
	}
	return false
}

// FetchWizard stages an fpk and returns its install-time form definition and
// signature confirmation requirement without installing anything.
//
// Staging is a read-only operation from the app's point of view: the daemon
// unpacks the package to its download area and identifies it. Verified on a
// live box that repeated staging leaves an installed app and its @appdata
// untouched.
func (a *LinuxAppCenter) FetchWizard(ctx context.Context, fpkPath string) (*AppWizard, error) {
	staged, err := a.StageFpk(ctx, fpkPath)
	if err != nil {
		return nil, err
	}
	// Nothing runs off this staging directory, so it can always be reaped — a
	// wizard the user then cancels must not leave a full unpacked copy behind.
	defer removeStagedPackage(staged.Path)

	info, err := stagedPackageInfo(ctx, staged)
	if err != nil {
		return nil, fmt.Errorf("读取安装向导失败: %w", err)
	}
	w := *info.WizardInfo
	volume := 0
	if w.InstalledVolumeID != nil {
		volume = *w.InstalledVolumeID
	}
	_, preflightErr := a.packagePreflight(ctx, staged, info)
	requiresConfirmation := errors.Is(preflightErr, ErrPackageConfirmationRequired)
	if preflightErr != nil && !requiresConfirmation {
		// Let the install flow surface the blocker over SSE instead of opening
		// the wizard or sending the user to confirm a signature first.
		w.HasWizard = false
		w.WizardContent = nil
	}
	return &AppWizard{
		AppName:                     staged.AppName,
		Version:                     staged.Version,
		HasWizard:                   w.HasWizard,
		Content:                     w.WizardContent,
		InstallVolumeID:             volume,
		RequiresPackageConfirmation: requiresConfirmation,
		PackageRisk:                 PackageRiskFromError(preflightErr),
		preflightErr:                preflightErr,
	}, nil
}

// InstallFpkWithWizard installs a NOT-YET-INSTALLED app through the daemon,
// passing the user's answers to the app's install wizard.
//
// This is what makes third-party installs equivalent to the native App
// Center's: apps that need a token, password or path can ask for it instead of
// silently starting up misconfigured. The daemon enforces the app's own
// required-field rules and answers 19000 naming any field left empty.
func (a *LinuxAppCenter) InstallFpkWithWizard(ctx context.Context, fpkPath string, dataVolume int, params []WizardParam) error {
	staged, err := a.StageFpk(ctx, fpkPath)
	if err != nil {
		return err
	}
	if staged.Installed {
		// Routing an installed app here would make the daemon treat it as a
		// fresh install; callers must use UpgradeFpk, which preserves data.
		removeStagedPackage(staged.Path)
		return fmt.Errorf("%s 已安装，请使用更新功能", staged.AppName)
	}
	if dataVolume <= 0 {
		removeStagedPackage(staged.Path)
		return fmt.Errorf("未指定数据存储卷。请在设置中选择安装位置后重试")
	}

	info, err := stagedPackageInfo(ctx, staged)
	if err != nil {
		removeStagedPackage(staged.Path)
		return fmt.Errorf("安装前检查失败: %w", err)
	}
	preflight, err := a.packagePreflight(ctx, staged, info)
	if err != nil {
		removeStagedPackage(staged.Path)
		return err
	}
	preflight.dataVolume = dataVolume
	if params == nil {
		params = []WizardParam{}
	}

	var task struct {
		TaskID string `json:"taskId"`
	}
	if err := daemonCall(ctx, routeInstallTask, map[string]any{
		"appName":          staged.AppName,
		"version":          staged.Version,
		"packageType":      staged.PackageType,
		"systemParameters": preflight.systemParameters(),
		"customParameters": params,
		"language":         "zh-CN",
	}, &task); err != nil {
		if errors.Is(err, ErrPackageConfirmationRequired) {
			removeStagedPackage(staged.Path)
		}
		return fmt.Errorf("安装失败: %w", err)
	}
	if err := a.waitTask(ctx, task.TaskID, "安装", a.verifyAppRegistered(staged.AppName)); err != nil {
		if errors.Is(err, ErrPackageConfirmationRequired) {
			removeStagedPackage(staged.Path)
		}
		return err
	}
	removeStagedPackage(staged.Path)
	return nil
}
