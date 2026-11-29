package agentlog

import (
	"bytes"
	"strings"
	"unicode/utf8"
)

const claudeSkillDescriptionRunes = 80

// ClaudeSkill 是 Claude 会话记录里 skill 清单的一项。Name 是 `/` 后面要打的名字。
type ClaudeSkill struct {
	Name        string `json:"name"`
	Description string `json:"description,omitempty"` // 描述的第一行，超长截断
}

// ClaudeSkills 从会话记录的 `skill_listing` 附件里扫出当前可调用的 skill：最后一次完整清单
// （isInitial:true）整体替换，之后的增量追加。逐行喂给 Scan，状态跨分块保留。
// dynamic_skill 不用看：本机会话记录里它报的名字都已在前后的清单里。
type ClaudeSkills struct {
	Initials int // 扫到的完整清单次数；为 0 时 List 只有增量
	skills   []ClaudeSkill
}

// Scan 处理一行 JSONL；不认识的行直接忽略。
func (s *ClaudeSkills) Scan(line []byte) {
	// 会话记录里多是大段工具输出，先按字面筛掉，免得逐行完整解析。
	if !bytes.Contains(line, []byte("skill_listing")) {
		return
	}
	record := parseJSONObject(string(line))
	attachment := asRecord(record["attachment"])
	if extractString(record["type"]) != "attachment" || extractString(attachment["type"]) != "skill_listing" {
		return
	}
	listed := claudeListedSkills(attachment)
	if isTrue(attachment["isInitial"]) {
		s.Initials++
		s.skills = s.skills[:0]
	}
	for _, skill := range listed {
		s.add(skill)
	}
}

// List 返回当前清单的副本，顺序同会话记录。
func (s *ClaudeSkills) List() []ClaudeSkill {
	return append([]ClaudeSkill(nil), s.skills...)
}

func (s *ClaudeSkills) add(skill ClaudeSkill) {
	for i := range s.skills {
		if s.skills[i].Name == skill.Name {
			if skill.Description != "" {
				s.skills[i].Description = skill.Description
			}
			return
		}
	}
	s.skills = append(s.skills, skill)
}

// claudeListedSkills 取一份清单里的 skill。有 names（目录名）时以它为准，content 只用来配描述：
// 描述里也可能有「- 」开头的列表行。2.1.138 及更早只有 content，每个「- 」行就是一项。
func claudeListedSkills(attachment map[string]any) []ClaudeSkill {
	described := make(map[string]string)
	var lines []ClaudeSkill
	for _, line := range strings.Split(rawString(attachment["content"]), "\n") {
		if skill, ok := claudeSkillLine(line); ok {
			lines = append(lines, skill)
			if _, seen := described[skill.Name]; !seen {
				described[skill.Name] = skill.Description
			}
		}
	}
	names, ok := attachment["names"].([]any)
	if !ok {
		return lines
	}
	skills := make([]ClaudeSkill, 0, len(names))
	for _, value := range names {
		if name := extractString(value); name != "" {
			skills = append(skills, ClaudeSkill{Name: name, Description: described[name]})
		}
	}
	return skills
}

// claudeSkillLine 解析「- 名字: 描述」或「- 目录名 (frontmatter 名): 描述」。插件 skill 的名字里带 `:`，
// 名字里没有空格，所以名字取到第一个空格为止。续行只属于描述，第一行之后的都不要。
func claudeSkillLine(line string) (ClaudeSkill, bool) {
	rest, ok := strings.CutPrefix(line, "- ")
	if !ok {
		return ClaudeSkill{}, false
	}
	name, description, _ := strings.Cut(rest, " ")
	if trimmed, colon := strings.CutSuffix(name, ":"); colon {
		name = trimmed
	} else if strings.HasPrefix(description, "(") {
		_, description, _ = strings.Cut(description, ")")
		description = strings.TrimPrefix(description, ":")
	}
	if name == "" {
		return ClaudeSkill{}, false
	}
	return ClaudeSkill{Name: name, Description: clipRunes(strings.TrimSpace(description), claudeSkillDescriptionRunes)}, true
}

func clipRunes(text string, limit int) string {
	if utf8.RuneCountInString(text) <= limit {
		return text
	}
	return string([]rune(text)[:limit]) + "…"
}
