package herdr

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/riba2534/herdrx/internal/agentlog"
	"github.com/riba2534/herdrx/internal/store"
)

const skillsCWD = "/srv/skills-project"

func claudeSkillListing(cwd string, initial bool, names ...string) string {
	content := make([]string, 0, len(names))
	quoted := make([]string, 0, len(names))
	for _, name := range names {
		content = append(content, "- "+name+": Synthetic skill "+name+".")
		quoted = append(quoted, fmt.Sprintf("%q", name))
	}
	return fmt.Sprintf(`{"type":"attachment","cwd":%q,"attachment":{"type":"skill_listing","content":%q,"skillCount":%d,"isInitial":%t,"names":[%s]},"timestamp":"2026-11-24T15:40:00.000Z"}`,
		cwd, strings.Join(content, "\n"), len(names), initial, strings.Join(quoted, ","))
}

// claudeFiller 是一行正好 size 字节（不含换行）的普通消息，用来把清单推离文件尾。
func claudeFiller(cwd string, size int) string {
	return claudeUser("u-fill", cwd, strings.Repeat("x", size-len(claudeUser("u-fill", cwd, ""))))
}

func skillNames(result ClaudeSkillsResult) []string {
	names := make([]string, 0, len(result.Skills))
	for _, skill := range result.Skills {
		names = append(names, skill.Name)
	}
	return names
}

type skillsFixture struct {
	t     *testing.T
	home  string
	path  string
	codec transcriptCodec
	token string
	cache claudeSkillsCache
	files *countingTranscriptFS
}

func newSkillsFixture(t *testing.T, lines ...string) *skillsFixture {
	f := &skillsFixture{t: t, home: t.TempDir(), codec: newTranscriptCodecForTest(t)}
	f.path = claudeSessionPath(f.home, skillsCWD, "sess-1")
	writeLines(t, f.path, lines)
	f.token = f.seal("sess-1", skillsCWD)
	f.files = &countingTranscriptFS{transcriptFS: &localTranscriptFS{home: f.home}}
	return f
}

func (f *skillsFixture) seal(session, cwd string, extra ...string) string {
	f.t.Helper()
	token, err := f.codec.seal(append([]string{agentlog.AgentClaude, session, agentlog.ClaudeProjectDir(cwd) + "/" + session + ".jsonl"}, extra...)...)
	if err != nil {
		f.t.Fatal(err)
	}
	return token
}

func (f *skillsFixture) read() ClaudeSkillsResult {
	return f.cache.read(context.Background(), f.files, f.codec, claudeScope(skillsCWD), f.token)
}

func (f *skillsFixture) expect(result ClaudeSkillsResult, stale bool, names ...string) {
	f.t.Helper()
	if result.Reason != "" || result.Stale != stale || !slices.Equal(skillNames(result), names) {
		f.t.Fatalf("result = %+v, want stale %v names %v", result, stale, names)
	}
}

func TestClaudeSkillsLastInitialPlusIncrements(t *testing.T) {
	f := newSkillsFixture(t,
		claudeSkillListing(skillsCWD, true, "old-alpha", "old-beta"),
		claudeUser("u-1", skillsCWD, "hello"),
		claudeSkillListing(skillsCWD, false, "old-increment"),
		claudeSkillListing(skillsCWD, true, "user-alpha", "proj-beta"),
		claudeSkillListing(skillsCWD, false, "nested-delta"),
		claudeUser("u-2", skillsCWD, "again"),
	)
	result := f.read()
	f.expect(result, false, "user-alpha", "proj-beta", "nested-delta")
	if result.Skills[0].Description != "Synthetic skill user-alpha." {
		t.Fatalf("description = %q", result.Skills[0].Description)
	}

	// 之后只读新增的字节：没有新内容时只有核对归属那一次读取，追加增量后看到它。
	reads := f.files.reads
	f.expect(f.read(), false, "user-alpha", "proj-beta", "nested-delta")
	if f.files.reads-reads != 1 {
		t.Fatalf("idle refresh took %d reads", f.files.reads-reads)
	}
	appendRaw(t, f.path, claudeSkillListing(skillsCWD, false, "nested-epsilon")+"\n")
	f.expect(f.read(), false, "user-alpha", "proj-beta", "nested-delta", "nested-epsilon")
	appendRaw(t, f.path, claudeSkillListing(skillsCWD, true, "fresh-gamma")+"\n")
	f.expect(f.read(), false, "fresh-gamma")
}

func TestClaudeSkillsWaitsForTheLastLineToFinish(t *testing.T) {
	f := newSkillsFixture(t, claudeSkillListing(skillsCWD, true, "user-alpha"))
	f.expect(f.read(), false, "user-alpha")
	listing := claudeSkillListing(skillsCWD, false, "nested-delta")
	appendRaw(t, f.path, listing[:40])
	f.expect(f.read(), false, "user-alpha")
	appendRaw(t, f.path, listing[40:]+"\n")
	f.expect(f.read(), false, "user-alpha", "nested-delta")
}

func TestClaudeSkillsBeforeTheFirstListing(t *testing.T) {
	f := newSkillsFixture(t)
	if err := os.WriteFile(f.path, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	f.expect(f.read(), false)
	appendRaw(t, f.path, claudeUser("u-1", skillsCWD, "hello")+"\n")
	f.expect(f.read(), false)
	appendRaw(t, f.path, claudeSkillListing(skillsCWD, true, "user-alpha")+"\n")
	f.expect(f.read(), false, "user-alpha")
}

func TestClaudeSkillsFindsTheInitialAcrossWindows(t *testing.T) {
	lines := []string{claudeSkillListing(skillsCWD, true, "too-old"), claudeSkillListing(skillsCWD, true, "user-alpha", "proj-beta")}
	for range 6 {
		lines = append(lines, claudeFiller(skillsCWD, 1<<20))
	}
	lines = append(lines, claudeSkillListing(skillsCWD, false, "nested-delta"))
	f := newSkillsFixture(t, lines...)
	f.expect(f.read(), false, "user-alpha", "proj-beta", "nested-delta")
}

// 清单那一行正好跨在两个窗口之间，第一个窗口里只有它的后半截。
func TestClaudeSkillsListingStraddlesTheWindow(t *testing.T) {
	listing := claudeSkillListing(skillsCWD, true, "user-alpha", "proj-beta")
	tailBytes := claudeSkillsWindowBytes - len(listing)/2
	f := newSkillsFixture(t, claudeSkillListing(skillsCWD, true, "too-old"), claudeFiller(skillsCWD, 2<<20), listing, claudeFiller(skillsCWD, tailBytes-1))
	info, err := os.Stat(f.path)
	if err != nil {
		t.Fatal(err)
	}
	listingEnd := info.Size() - int64(tailBytes) - 1
	if start := info.Size() - claudeSkillsWindowBytes; start <= listingEnd-int64(len(listing)) || start >= listingEnd {
		t.Fatalf("listing does not straddle the window: size %d", info.Size())
	}
	f.expect(f.read(), false, "user-alpha", "proj-beta")
}

func TestClaudeSkillsOverBudgetFallsBackToTheHead(t *testing.T) {
	lines := []string{claudeUser("u-1", skillsCWD, "hello"), claudeSkillListing(skillsCWD, true, "head-alpha"), claudeFiller(skillsCWD, 2<<20), claudeSkillListing(skillsCWD, true, "lost-beta")}
	for range 9 {
		lines = append(lines, claudeFiller(skillsCWD, 1<<20))
	}
	lines = append(lines, claudeSkillListing(skillsCWD, false, "nested-delta"))
	f := newSkillsFixture(t, lines...)
	f.expect(f.read(), true, "head-alpha", "nested-delta")
	appendRaw(t, f.path, claudeSkillListing(skillsCWD, false, "nested-epsilon")+"\n")
	f.expect(f.read(), true, "head-alpha", "nested-delta", "nested-epsilon")
	appendRaw(t, f.path, claudeSkillListing(skillsCWD, true, "fresh-gamma")+"\n")
	f.expect(f.read(), false, "fresh-gamma")
}

// 文件只比预算长一点：补读的文件头和尾部读过的部分连着，整份文件都读过了，结果是准的。
func TestClaudeSkillsJustPastBudgetReadsTheWholeFile(t *testing.T) {
	lines := []string{claudeSkillListing(skillsCWD, true, "head-alpha"), claudeSkillListing(skillsCWD, true, "user-alpha")}
	for range 8 {
		lines = append(lines, claudeFiller(skillsCWD, 1<<20))
	}
	f := newSkillsFixture(t, lines...)
	f.expect(f.read(), false, "user-alpha")
}

func TestClaudeSkillsRescansAReplacedOrShrunkFile(t *testing.T) {
	f := newSkillsFixture(t, claudeSkillListing(skillsCWD, true, "user-alpha"), claudeUser("u-1", skillsCWD, strings.Repeat("y", 4096)))
	f.expect(f.read(), false, "user-alpha")

	writeLines(t, f.path, []string{claudeSkillListing(skillsCWD, true, "short-beta")})
	f.expect(f.read(), false, "short-beta")

	replacement := f.path + ".new"
	writeLines(t, replacement, []string{claudeSkillListing(skillsCWD, true, "renamed-gamma"), claudeUser("u-1", skillsCWD, strings.Repeat("z", 8192))})
	if err := os.Rename(replacement, f.path); err != nil {
		t.Fatal(err)
	}
	f.expect(f.read(), false, "renamed-gamma")
}

// 增量里夹着一行超过一个窗口的记录：整行跳过，后面的增量照常读到。
func TestClaudeSkillsSkipsALineLongerThanAWindow(t *testing.T) {
	f := newSkillsFixture(t, claudeSkillListing(skillsCWD, true, "user-alpha"))
	f.expect(f.read(), false, "user-alpha")
	appendRaw(t, f.path, claudeFiller(skillsCWD, 3<<19)+"\n"+claudeSkillListing(skillsCWD, false, "nested-delta")+"\n")
	f.expect(f.read(), false, "user-alpha", "nested-delta")
}

func TestClaudeSkillsRejectsTokensOutsideThePane(t *testing.T) {
	f := newSkillsFixture(t, claudeSkillListing(skillsCWD, true, "user-alpha"))
	otherCWD := "/srv/other-project"
	writeLines(t, claudeSessionPath(f.home, otherCWD, "sess-2"), []string{claudeSkillListing(otherCWD, true, "foreign-skill")})
	// 两个 cwd 编码成同一个项目目录，只能靠记录里的 cwd 区分。
	collidingCWD := "/srv/skills/project"
	if agentlog.ClaudeProjectDir(collidingCWD) != agentlog.ClaudeProjectDir(skillsCWD) {
		t.Fatal("fixture cwds no longer share a project directory")
	}
	writeLines(t, claudeSessionPath(f.home, collidingCWD, "sess-4"), []string{claudeSkillListing(collidingCWD, true, "foreign-skill")})
	codexToken, err := f.codec.seal(agentlog.AgentCodex, "sess-1", agentlog.ClaudeProjectDir(skillsCWD)+"/sess-1.jsonl")
	if err != nil {
		t.Fatal(err)
	}
	cases := []struct {
		name   string
		scope  TranscriptScope
		token  string
		reason string
	}{
		{"other project", claudeScope(skillsCWD), f.seal("sess-2", otherCWD), ChatReasonSessionUnavailable},
		{"same project directory, other cwd", claudeScope(skillsCWD), f.seal("sess-4", collidingCWD), ChatReasonSessionUnavailable},
		{"codex token", claudeScope(skillsCWD), codexToken, ChatReasonSessionUnavailable},
		{"cursor instead of session", claudeScope(skillsCWD), f.seal("sess-1", skillsCWD, "0"), ChatReasonSessionUnavailable},
		{"garbage", claudeScope(skillsCWD), "not-a-token", ChatReasonSessionUnavailable},
		{"empty", claudeScope(skillsCWD), "", ChatReasonSessionUnavailable},
		{"missing file", claudeScope(skillsCWD), f.seal("sess-3", skillsCWD), ChatReasonSessionUnavailable},
		{"codex pane", codexScope(skillsCWD), f.token, ChatReasonUnsupportedAgent},
		{"relative cwd", TranscriptScope{Agent: agentlog.AgentClaude, CWD: "srv/skills-project"}, f.token, ChatReasonCWDUnavailable},
	}
	for _, test := range cases {
		result := f.cache.read(context.Background(), f.files, f.codec, test.scope, test.token)
		if result.Reason != test.reason || len(result.Skills) != 0 {
			t.Errorf("%s: %+v, want %s", test.name, result, test.reason)
		}
	}
	f.expect(f.read(), false, "user-alpha")
}

// 本机与 Tailcat 走同一套读取；Tailcat 的远端读取器每段最多回 1MB、整包最多 2MB，文件比这大也要读得到。
func TestClaudeSkillsEndpoints(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	cwd := "/srv/tailcat-skills"
	lines := []string{claudeSkillListing(cwd, true, "user-alpha", "example-plugin:review")}
	for range 3 {
		lines = append(lines, claudeFiller(cwd, 1<<20))
	}
	lines = append(lines, claudeSkillListing(cwd, false, "nested-delta"))
	writeLines(t, claudeSessionPath(home, cwd, "sess-1"), lines)
	endpoints := map[string]Endpoint{
		"local":   &LocalEndpoint{},
		"tailcat": &SSHEndpoint{host: store.Host{Transport: "tailcat"}, client: &tailcatLiveTransport{}},
	}
	for name, endpoint := range endpoints {
		page, err := endpoint.(TranscriptEndpoint).Transcript(context.Background(), claudeScope(cwd), TranscriptRequest{})
		if err != nil || len(page.Candidates) != 1 {
			t.Fatalf("%s: candidates %+v %v", name, page, err)
		}
		reader, ok := AsClaudeSkillsEndpoint(endpoint)
		if !ok {
			t.Fatalf("%s: no skills capability", name)
		}
		result, err := reader.ClaudeSkills(context.Background(), claudeScope(cwd), page.Candidates[0].ID)
		if err != nil || result.Reason != "" || result.Stale || !slices.Equal(skillNames(result), []string{"user-alpha", "example-plugin:review", "nested-delta"}) {
			t.Fatalf("%s: %+v %v", name, result, err)
		}
	}
}

func TestClaudeSkillsCacheIsBounded(t *testing.T) {
	var cache claudeSkillsCache
	for index := range claudeSkillsCacheLimit + 10 {
		cache.put(filepath.Join("project", fmt.Sprint(index)), &claudeSkillsLog{})
	}
	if len(cache.entries) != claudeSkillsCacheLimit {
		t.Fatalf("entries = %d", len(cache.entries))
	}
}
