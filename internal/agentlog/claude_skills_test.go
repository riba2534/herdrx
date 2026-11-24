package agentlog

import (
	"bytes"
	"os"
	"reflect"
	"strings"
	"testing"
)

func scanSkills(lines ...string) *ClaudeSkills {
	var skills ClaudeSkills
	for _, line := range lines {
		skills.Scan([]byte(line))
	}
	return &skills
}

// testdata/claude_skills.jsonl 是合成样本，形状照 Claude Code 2.1.331 写盘的记录：两次完整清单、
// 工具结果里引用的清单字样、dynamic_skill 与随后的增量清单。
func TestClaudeSkillsFixture(t *testing.T) {
	data, err := os.ReadFile("testdata/claude_skills.jsonl")
	if err != nil {
		t.Fatal(err)
	}
	var skills ClaudeSkills
	for _, line := range bytes.Split(data, []byte("\n")) {
		skills.Scan(line)
	}
	want := []ClaudeSkill{
		{Name: "dir-epsilon", Description: "Synthetic skill whose folder name differs."},
		{Name: "user-alpha", Description: "Synthetic user-level skill alpha, updated."},
		{Name: "proj-beta", Description: "Synthetic project skill beta."},
		{Name: "example-plugin:review", Description: "Synthetic plugin skill."},
		{Name: "long-skill", Description: strings.Repeat("Synthetic skill with a long description. ", 2)[:80] + "…"},
		{Name: "bullet-host", Description: "Synthetic skill whose description has a list:"},
		{Name: "cmd-gamma", Description: "Synthetic custom command gamma."},
		{Name: "bare-name"},
		{Name: "nested-delta", Description: "Synthetic nested skill delta. (from sub/.claude/skills — applies when working on…"},
	}
	if skills.Initials != 2 || !reflect.DeepEqual(skills.List(), want) {
		t.Fatalf("Initials = %d\n got %+v\nwant %+v", skills.Initials, skills.List(), want)
	}
}

func skillListing(initial bool, content string, names ...string) string {
	flag, list := "false", ""
	if initial {
		flag = "true"
	}
	if names != nil {
		list = `,"names":["` + strings.Join(names, `","`) + `"]`
	}
	return `{"type":"attachment","attachment":{"type":"skill_listing","content":"` + content + `","isInitial":` + flag + list + `}}`
}

func TestClaudeSkillsMerge(t *testing.T) {
	cases := []struct {
		name     string
		lines    []string
		initials int
		want     []string
	}{
		{"increment before initial", []string{skillListing(false, `- a: x`, "a")}, 0, []string{"a"}},
		{"initial replaces", []string{skillListing(true, `- a: x`, "a"), skillListing(false, `- b: x`, "b"), skillListing(true, `- c: x`, "c")}, 2, []string{"c"}},
		{"increment appends", []string{skillListing(true, `- a: x`, "a"), skillListing(false, `- b: x`, "b"), skillListing(false, `- a: y`, "a")}, 1, []string{"a", "b"}},
		{"empty initial", []string{skillListing(true, `- a: x`, "a"), skillListing(true, ``)}, 2, nil},
	}
	for _, test := range cases {
		skills := scanSkills(test.lines...)
		var got []string
		for _, skill := range skills.List() {
			got = append(got, skill.Name)
		}
		if skills.Initials != test.initials || !reflect.DeepEqual(got, test.want) {
			t.Errorf("%s: Initials = %d names = %v, want %d %v", test.name, skills.Initials, got, test.initials, test.want)
		}
	}
}

// 2.1.138 及更早的清单没有 names，只能逐行读 content。
func TestClaudeSkillsContentOnly(t *testing.T) {
	skills := scanSkills(skillListing(true, `- user-alpha: Synthetic skill alpha.\n  continued here\n- example-plugin:review: Synthetic plugin skill.\n- dir-epsilon (named-epsilon): Synthetic renamed skill.\n- bare-name\n\nnot a list line`))
	want := []ClaudeSkill{
		{Name: "user-alpha", Description: "Synthetic skill alpha."},
		{Name: "example-plugin:review", Description: "Synthetic plugin skill."},
		{Name: "dir-epsilon", Description: "Synthetic renamed skill."},
		{Name: "bare-name"},
	}
	if got := skills.List(); !reflect.DeepEqual(got, want) {
		t.Fatalf("got %+v\nwant %+v", got, want)
	}
}

func TestClaudeSkillsDescriptionClipsRunes(t *testing.T) {
	skills := scanSkills(skillListing(true, `- zh: `+strings.Repeat("中", 81), "zh"))
	if got := skills.List()[0].Description; got != strings.Repeat("中", 80)+"…" {
		t.Fatalf("Description = %q", got)
	}
}

func TestClaudeSkillsIgnoresNoise(t *testing.T) {
	skills := scanSkills("", "not json skill_listing", `{"type":"summary"}`,
		`{"type":"user","message":{"content":"{\"type\":\"attachment\",\"attachment\":{\"type\":\"skill_listing\",\"isInitial\":true,\"names\":[\"x\"]}}"}}`,
		`{"type":"attachment","attachment":{"type":"invoked_skills","skills":[{"name":"skill_listing"}]}}`)
	if skills.Initials != 0 || len(skills.List()) != 0 {
		t.Fatalf("skills = %+v", skills)
	}
}
