import { text } from "@tau/bash";
import { input } from "@tau/core";
import { added, positiveId, repo } from "./github.js";

export const number = positiveId(input.number);
const [owner, name] = repo.split("/");

async function graphql(query, variables) {
  const output = await text("gh api graphql --input -", {
    stdin: JSON.stringify({ query, variables }),
    timeout: 30_000,
  });
  return JSON.parse(output).data;
}

// Fetch the first page with the parent, then follow each connection's own cursor.
export function connection(field, fields, args = "") {
  const selection = `pageInfo { hasNextPage endCursor } nodes { ${fields} }`;
  return {
    query: `${field}(first:100 ${args}) { ${selection} }`,
    async read(parent) {
      let page = parent[field];
      const items = [];
      for (;;) {
        // Missing data must not look like a list of removals and then additions.
        if (!page?.nodes || page.nodes.includes(null))
          throw new Error(
            `Incomplete GitHub data: ${parent.__typename}.${field}`,
          );
        items.push(...page.nodes);
        if (!page.pageInfo.hasNextPage) return items;
        if (!page.pageInfo.endCursor)
          throw new Error(`Missing pagination cursor for ${field}`);
        const { node } = await graphql(
          `query($id:ID!, $after:String!) {
          node(id:$id) { ... on ${parent.__typename} {
            ${field}(first:100 after:$after ${args}) { ${selection} }
          } }
        }`,
          { id: parent.id, after: page.pageInfo.endCursor },
        );
        page = node?.[field];
      }
    },
  };
}

export const comments = connection("comments", "id url author { login }");

export async function discussion(kind, fields) {
  const { repository } = await graphql(
    `query($owner:String!, $name:String!, $number:Int!) {
    repository(owner:$owner, name:$name) {
      item: ${kind}(number:$number) {
        __typename id url state ${comments.query} ${fields}
      }
    }
  }`,
    { owner, name, number },
  );
  const item = repository?.item;
  if (!item) throw new Error(`GitHub did not return ${kind} ${repo}#${number}`);
  item.comments = await comments.read(item);
  return item;
}

export function reportComments(report, current, previous, path) {
  for (const comment of added(current, previous)) {
    const author = comment.author?.login;
    const action =
      path == null ? "posted a comment" : "posted an inline comment";
    report(`${author ?? "A deleted user"} ${action}`, {
      author,
      path,
      url: comment.url,
    });
  }
}
