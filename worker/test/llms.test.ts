import { describe, expect, it } from "vitest";
import { llmsTxt } from "../src/llms";

describe("llms.txt", () => {
  it("documents the publish response as one parseable JSON object", () => {
    const section = llmsTxt("example.com").match(/## Response \(JSON\)\n([\s\S]*?)\n## /)![1]!;
    const opened = section.split("{").length - 1;
    expect(section.split("}").length - 1).toBe(opened);
    const example = section.slice(section.indexOf("{"), section.indexOf("\n}") + 2).replace(/\s+\/\/.*$/gm, "");
    expect(Object.keys(JSON.parse(example))).toEqual(["url", "id", "username", "fileCount", "bytes", "ownerToken"]);
  });

  // Regression: every instance sent its agents to install the canonical skill,
  // which publishes to agenthost.page.
  it("points another instance only at its own skill", () => {
    const own = llmsTxt("example.com");
    expect(own).toContain("fetch https://example.com/skill/SKILL.md");
    expect(own).not.toMatch(/agenthost\.page|github\.com|skills install|skills add|skills tap/);
    for (const line of ["https://github.com/ceifa/agenthost/tree/main/skills/agenthost", "npx skills add ceifa/agenthost --skill agenthost"]) {
      expect(llmsTxt("agenthost.page")).toContain(line);
    }
  });

  it("says the ownerToken is a secret", () => {
    expect(llmsTxt("example.com")).toContain("Never put the ownerToken in a published file, a commit, or the url you hand a human.");
  });
});
