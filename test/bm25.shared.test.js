import { describe, expect, it } from "vitest";
import { rankBm25 } from "../dist/core/utils/bm25.js";

const documents = (texts) => texts.map((text, index) => ({ id: String(index), text }));

describe("BM25 ranking", () => {
  it("splits identifiers and normalizes case and plurals", () => {
    const docs = documents(["listGitHubIssues", "search_documents", "unrelated"]);
    expect(rankBm25("github issue", docs, 8).map((match) => match.id)).toEqual(["0"]);
    expect(rankBm25("SEARCH document", docs, 8).map((match) => match.id)).toEqual(["1"]);
  });

  it("keeps ties stable, deduplicates query terms, and limits positive matches", () => {
    const docs = documents(["issue", "issue", "document"]);
    expect(rankBm25("issue issue", docs, 8)).toEqual(rankBm25("issue", docs, 8));
    expect(rankBm25("issue", docs, 1).map((match) => match.id)).toEqual(["0"]);
    expect(rankBm25("issue", docs, 8).map((match) => match.id)).toEqual(["0", "1"]);
    expect(rankBm25("the and with", docs, 8)).toEqual([]);
    expect(rankBm25("unknown", docs, 8)).toEqual([]);
    expect(rankBm25("issue", [], 8)).toEqual([]);
    expect(rankBm25("issue", docs, 0)).toEqual([]);
  });
});
