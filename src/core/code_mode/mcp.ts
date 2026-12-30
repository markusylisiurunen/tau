import { z } from "zod";
import type { McpManager } from "../mcp/manager.js";
import { searchMcpTools } from "./mcp_search.js";
import type { ModelInference } from "./models.js";
import { type CodeModePackage, definePackage, method } from "./package.js";

const nameSchema = z.string().trim().min(1).max(256);
const listOptionsSchema = z
  .object({
    query: z.string().trim().min(1).max(1_000).optional(),
    limit: z.number().int().min(1).max(100).default(20),
    offset: z.number().int().nonnegative().default(0),
  })
  .strict();

const listArgs = z.tuple([nameSchema, listOptionsSchema.optional()]);

// Every term must occur in the item's text; matching is case-insensitive.
function paginate<T>(
  items: T[],
  options: z.output<typeof listOptionsSchema> | undefined,
  text: (item: T) => string,
): { items: T[]; total: number; nextOffset?: number } {
  const { query, limit, offset } = options ?? listOptionsSchema.parse({});
  const terms = query?.toLowerCase().split(/\s+/) ?? [];
  const matching = items.filter((item) => {
    const haystack = text(item).toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
  const page = matching.slice(offset, offset + limit);
  return {
    items: page,
    total: matching.length,
    ...(offset + page.length < matching.length ? { nextOffset: offset + page.length } : {}),
  };
}

export function createMcpPackage(
  manager: () => McpManager,
  models: ModelInference,
): CodeModePackage {
  return definePackage(
    "mcp",
    "Call tools and read resources from the MCP servers listed in your instructions.",
    {
      listServers: method(z.tuple([]), () => manager().listServers()),
      searchTools: method(
        z.tuple([
          z.string().trim().min(1).max(1_000),
          z
            .strictObject({
              server: nameSchema.optional(),
              limit: z.number().int().min(1).max(100).default(8),
            })
            .optional(),
        ]),
        ([query, options], { signal }) =>
          searchMcpTools(manager(), models, query, options ?? { limit: 8 }, signal),
      ),
      listTools: method(listArgs, async ([server, options], { signal }) => {
        const catalog = await manager().listTools(server, signal);
        const { items, ...page } = paginate(
          catalog.tools,
          options,
          (tool) => `${tool.name} ${tool.description ?? ""}`,
        );
        return {
          ...(catalog.instructions ? { instructions: catalog.instructions } : {}),
          tools: items.map((tool) => ({
            name: tool.name,
            ...(tool.description ? { description: tool.description } : {}),
          })),
          ...page,
        };
      }),
      describeTool: method(
        z.tuple([nameSchema, nameSchema]),
        async ([server, name], { signal }) => {
          const tool = await manager().describeTool(server, name, signal);
          return {
            name: tool.name,
            ...(tool.description ? { description: tool.description } : {}),
            inputSchema: tool.inputSchema,
            ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
            ...(tool.annotations ? { annotations: tool.annotations } : {}),
          };
        },
      ),
      callTool: method(
        z.tuple([nameSchema, nameSchema, z.record(z.string(), z.unknown())]),
        ([server, name, input], { signal }) => manager().callTool(server, name, input, signal),
      ),
      listResources: method(listArgs, async ([server, options], { signal }) => {
        const { items, ...page } = paginate(
          await manager().listResources(server, signal),
          options,
          (resource) =>
            `${resource.uri} ${resource.name} ${resource.title ?? ""} ${resource.description ?? ""}`,
        );
        return { resources: items, ...page };
      }),
      listResourceTemplates: method(listArgs, async ([server, options], { signal }) => {
        const { items, ...page } = paginate(
          await manager().listResourceTemplates(server, signal),
          options,
          (template) =>
            `${template.uriTemplate} ${template.name} ${template.title ?? ""} ${template.description ?? ""}`,
        );
        return { resourceTemplates: items, ...page };
      }),
      readResource: method(
        z.tuple([nameSchema, z.string().trim().min(1).max(8_192)]),
        ([server, uri], { signal }) => manager().readResource(server, uri, signal),
      ),
    },
  );
}
