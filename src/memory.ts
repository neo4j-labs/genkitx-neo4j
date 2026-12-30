import { Genkit } from "genkit";
import { Neo4jParams } from ".";
import { getDefaultConfig } from "./config";
import { z } from "zod";

export async function configureNeo4jAgentMemoryTools<
  EmbedderCustomOptions extends z.ZodTypeAny,
>(ai: Genkit, params: Neo4jParams<EmbedderCustomOptions>) {
  let MemoryClient: any;

  // Dynamic import with fallback
  try {
    // @ts-ignore: Ignore missing module error for dynamic import
    const agentMemory = await import("@neo4j-labs/agent-memory");
    MemoryClient = agentMemory.MemoryClient;
  } catch (err: any) {
    console.error("DYNAMIC IMPORT ERROR:", err);
    throw new Error(
      `You must install '@neo4j-labs/agent-memory' to use the agent memory tools. \n` +
        `Internal Error Detail: ${err.message}`,
    );
  }

  const { indexId } = params;
  const agentMemoryConfig = params.agentMemory ?? {};

  const sessionIdFor = async (context: unknown): Promise<string> => {
    if (context === undefined || context === null) {
      throw new Error("Unauthorized memory session.");
    }

    if (!agentMemoryConfig.resolveSessionId) {
      throw new Error(
        "agentMemory.resolveSessionId is required for session-scoped memory tools.",
      );
    }

    const sessionId = await agentMemoryConfig.resolveSessionId(context);

    if (typeof sessionId !== "string" || !sessionId.trim()) {
      throw new Error("Unauthorized memory session.");
    }

    return sessionId;
  };

  const memoryEndpoint =
    agentMemoryConfig.endpoint ?? process.env.MEMORY_ENDPOINT;

  if (!memoryEndpoint) {
    throw new Error(
      "Agent Memory endpoint is required when enableAgentMemoryTools is true. " +
        "Configure agentMemory.endpoint or set MEMORY_ENDPOINT.",
    );
  }

  let parsedMemoryEndpoint: URL;

  try {
    parsedMemoryEndpoint = new URL(memoryEndpoint);
  } catch {
    throw new Error(
      `Invalid Agent Memory endpoint '${memoryEndpoint}'. ` +
        "Expected a valid HTTP or HTTPS URL.",
    );
  }

  if (
    parsedMemoryEndpoint.protocol !== "http:" &&
    parsedMemoryEndpoint.protocol !== "https:"
  ) {
    throw new Error(
      `Invalid Agent Memory endpoint '${memoryEndpoint}'. ` +
        "Agent Memory requires an HTTP or HTTPS service endpoint, " +
        "not a Neo4j Bolt URI.",
    );
  }

  const memoryClient = new MemoryClient({
    endpoint: memoryEndpoint,

    ...(agentMemoryConfig.apiKey
      ? { apiKey: agentMemoryConfig.apiKey }
      : process.env.MEMORY_API_KEY
        ? { apiKey: process.env.MEMORY_API_KEY }
        : {}),

    ...(agentMemoryConfig.workspaceId
      ? { workspaceId: agentMemoryConfig.workspaceId }
      : process.env.MEMORY_WORKSPACE_ID
        ? { workspaceId: process.env.MEMORY_WORKSPACE_ID }
        : {}),
  });

  const authorizeTrace = async (
    traceId: string,
    context: unknown,
  ): Promise<void> => {
    const sessionId = await sessionIdFor(context);

    const trace = await memoryClient.reasoning.getTraceWithSteps(traceId);

    if (!trace || trace.id !== traceId || trace.sessionId !== sessionId) {
      throw new Error("Unauthorized reasoning trace.");
    }
  };

  const authorizeStep = async (
    stepId: string,
    traceId: string,
    context: unknown,
  ): Promise<void> => {
    const sessionId = await sessionIdFor(context);

    const trace = await memoryClient.reasoning.getTraceWithSteps(traceId);

    if (
      !trace ||
      trace.id !== traceId ||
      trace.sessionId !== sessionId ||
      !Array.isArray(trace.steps)
    ) {
      throw new Error("Unauthorized reasoning step.");
    }

    const step = trace.steps.find(
      (item: { id: string; traceId: string }) =>
        item.id === stepId && item.traceId === traceId,
    );

    if (!step) {
      throw new Error("Unauthorized reasoning step.");
    }
  };

  /**
   * Helper to resolve a name or ID to a valid UUID.
   * If the input is not a UUID, it attempts to find an entity with that name.
   */
  const resolveId = async (idOrName: string): Promise<string> => {
    const uuidRegex =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (uuidRegex.test(idOrName)) {
      return idOrName;
    }
    try {
      const entity = await memoryClient.longTerm.getEntityByName(idOrName);
      if (entity && entity.id) {
        return entity.id;
      }
    } catch (err) {
      // If resolution fails, we pass the original string and let the backend handle the validation error
    }
    return idOrName;
  };

  // Optional: Validate connection once at startup
  try {
    await memoryClient.connect();
  } catch (err) {
    console.warn(
      `[Genkit Neo4j] Warning: Could not connect to memory endpoint at ${memoryEndpoint}. Tools might fail.`,
    );
  }

  // TIER BRONZE: SHORT-TERM MEMORY TOOLS ---

  ai.defineTool(
    {
      name: `neo4j/${indexId}/addMemoryMessage`,
      description: "Save a message to the current conversation session.",
      inputSchema: z
        .object({
          role: z
            .enum(["user", "assistant", "system"])
            .describe("The role of the message sender"),
          content: z.string().describe("The text content of the message"),
          metadata: z
            .record(z.any())
            .optional()
            .describe("Optional metadata to attach to the message"),
        })
        .strict(),
    },
    async (input, { context }) => {
      const sessionId = await sessionIdFor(context);

      const msg = await memoryClient.shortTerm.addMessage(
        sessionId,
        input.role as any,
        input.content,
        { metadata: input.metadata },
      );
      return {
        id: msg.id,
        role: msg.role,
        content: msg.content,
        timestamp: msg.timestamp,
      };
    },
  );

  ai.defineTool(
    {
      name: `neo4j/${indexId}/getMemoryConversation`,
      description: "Retrieve the history of the current conversation session.",
      inputSchema: z
        .object({
          limit: z
            .number()
            .optional()
            .describe("Maximum number of messages to retrieve"),
        })
        .strict(),
    },
    async (input, { context }) => {
      const sessionId = await sessionIdFor(context);

      const conv = await memoryClient.shortTerm.getConversation(sessionId, {
        limit: input.limit,
      });

      return conv;
    },
  );

  ai.defineTool(
    {
      name: `neo4j/${indexId}/clearMemorySession`,
      description: "Delete messages from the authorized conversation session.",
      inputSchema: z.object({}).strict(),
    },
    async (_input, { context }) => {
      const sessionId = await sessionIdFor(context);

      if (
        !agentMemoryConfig.authorizeSessionDeletion ||
        (await agentMemoryConfig.authorizeSessionDeletion(
          context,
          sessionId,
        )) !== true
      ) {
        throw new Error("Unauthorized memory session deletion.");
      }

      await memoryClient.shortTerm.clearSession(sessionId);

      return `Session ${sessionId} cleared.`;
    },
  );

  // TIER BRONZE / SILVER: LONG-TERM MEMORY TOOLS ---

  ai.defineTool(
    {
      name: `neo4j/${indexId}/addMemoryEntity`,
      description:
        "Save a person, organization, place, or important concept into long-term memory.",
      inputSchema: z.object({
        name: z
          .string()
          .describe(
            "Name of the entity (e.g. 'John Doe', 'React', 'Acme Corp')",
          ),
        entityType: z
          .string()
          .describe(
            "Type of entity (e.g. 'PERSON', 'TECHNOLOGY', 'ORGANIZATION')",
          ),
        description: z
          .string()
          .optional()
          .describe("Optional description or context of the entity"),
      }),
    },
    async (input) => {
      const entity = await memoryClient.longTerm.addEntity(
        input.name,
        input.entityType,
        { description: input.description },
      );
      return `Entity '${input.name}' saved successfully to memory. ID: ${entity.id}`;
    },
  );

  ai.defineTool(
    {
      name: `neo4j/${indexId}/addMemoryFact`,
      description:
        "Save a factual statement about a subject into long-term memory.",
      inputSchema: z.object({
        subject: z
          .string()
          .describe("The subject of the fact (e.g. 'The Eiffel Tower')"),
        predicate: z
          .string()
          .describe("The relationship/property (e.g. 'is located in')"),
        object: z
          .string()
          .describe("The object/value of the fact (e.g. 'Paris')"),
      }),
    },
    async (input) => {
      const fact = await memoryClient.longTerm.addFact(
        input.subject,
        input.predicate,
        input.object,
      );
      return `Fact saved: ${fact.subject} ${fact.predicate} ${fact.object}`;
    },
  );

  ai.defineTool(
    {
      name: `neo4j/${indexId}/addMemoryPreference`,
      description:
        "Save a user preference or personal detail into long-term memory.",
      inputSchema: z.object({
        category: z
          .string()
          .describe(
            "Category of the preference (e.g. 'dietary', 'language', 'style')",
          ),
        preference: z
          .string()
          .describe("The preference value (e.g. 'prefers dark mode')"),
        context: z
          .string()
          .optional()
          .describe("Optional context when this preference applies"),
      }),
    },
    async (input) => {
      await memoryClient.longTerm.addPreference(
        input.category,
        input.preference,
        { context: input.context },
      );
      return `Preference saved under category '${input.category}'.`;
    },
  );

  // Temporarily disabled due to an upstream Agent Memory / TCK issue:
  // AttributeError: 'Relationship' object has no attribute 'properties'.
  // Re-enable after upstream fix.

  const ENABLE_RELATIONSHIP_TOOL = false;

  if (ENABLE_RELATIONSHIP_TOOL) {
    ai.defineTool(
      {
        name: `neo4j/${indexId}/addMemoryRelationship`,
        description:
          "Create a semantic relationship between two entities in the Knowledge Graph.",
        inputSchema: z.object({
          sourceId: z.string().describe("The ID or name of the source entity"),
          targetId: z.string().describe("The ID or name of the target entity"),
          type: z
            .string()
            .describe(
              "The type of relationship (e.g. 'WORKS_FOR', 'FRIEND_OF'). Use UPPER_SNAKE_CASE.",
            ),
          properties: z
            .record(z.any())
            .optional()
            .describe("Optional properties/metadata for the relationship"),
        }),
      },
      async (input) => {
        const sourceId = await resolveId(input.sourceId);
        const targetId = await resolveId(input.targetId);
        await memoryClient.longTerm.addRelationship(
          sourceId,
          targetId,
          input.type,
          { properties: input.properties },
        );
        return `Relationship '${input.type}' created between '${input.sourceId}' and '${input.targetId}'.`;
      },
    );
  }

  ai.defineTool(
    {
      name: `neo4j/${indexId}/searchMemoryEntities`,
      description:
        "Search for previously saved entities, facts, or preferences using semantic search.",
      inputSchema: z.object({
        query: z
          .string()
          .describe("Natural language query to search in memory"),
        limit: z.number().optional().describe("Maximum results to return"),
      }),
    },
    async (input) => {
      const results = await memoryClient.longTerm.searchEntities(input.query, {
        limit: input.limit,
      });
      return results;
    },
  );

  ai.defineTool(
    {
      name: `neo4j/${indexId}/getRelatedMemoryEntities`,
      description:
        "Retrieve entities related to a specific entity by traversing the Knowledge Graph.",
      inputSchema: z.object({
        entityId: z.string().describe("The ID of the starting entity"),
        relationshipType: z
          .string()
          .optional()
          .describe("Optional filter by relationship type"),
        depth: z.number().optional().describe("Traversal depth (default: 1)"),
      }),
    },
    async (input) => {
      const entityId = await resolveId(input.entityId);
      return await memoryClient.longTerm.getRelatedEntities(entityId, {
        relationshipType: input.relationshipType,
        depth: input.depth,
      });
    },
  );

  ai.defineTool(
    {
      name: `neo4j/${indexId}/mergeDuplicateMemoryEntities`,
      description:
        "Merge two entities that represent the same real-world concept.",
      inputSchema: z.object({
        sourceId: z
          .string()
          .describe("The ID of the duplicate entity to be removed"),
        targetId: z.string().describe("The ID of the primary entity to keep"),
        canonicalName: z
          .string()
          .optional()
          .describe("Optional new canonical name for the merged entity"),
      }),
    },
    async (input) => {
      const sourceId = await resolveId(input.sourceId);
      const targetId = await resolveId(input.targetId);
      const merged = await memoryClient.longTerm.mergeDuplicateEntities(
        sourceId,
        targetId,
        { canonicalName: input.canonicalName },
      );
      return `Entities merged into '${merged.name}' (${merged.id}).`;
    },
  );

  // TIER SILVER: REASONING MEMORY TOOLS ---

  ai.defineTool(
    {
      name: `neo4j/${indexId}/startReasoningTrace`,
      description:
        "Start a reasoning trace for a complex task in the current session.",
      inputSchema: z
        .object({
          task: z
            .string()
            .describe("The task or question you are trying to resolve"),
        })
        .strict(),
    },
    async (input, { context }) => {
      const sessionId = await sessionIdFor(context);

      const trace = await memoryClient.reasoning.startTrace(
        sessionId,
        input.task,
      );

      return {
        message: "Trace started. Use traceId for subsequent steps.",
        traceId: trace.id,
      };
    },
  );

  ai.defineTool(
    {
      name: `neo4j/${indexId}/addReasoningStep`,
      description: "Add a logical step to an existing reasoning trace.",
      inputSchema: z
        .object({
          traceId: z.string().describe("The trace ID from startReasoningTrace"),
          thought: z
            .string()
            .describe("Your internal logical reasoning for this step"),
          action: z.string().describe("The action you are taking"),
          observation: z
            .string()
            .optional()
            .describe("Optional observation or result from the action"),
        })
        .strict(),
    },
    async (input, { context }) => {
      await authorizeTrace(input.traceId, context);
      const step = await memoryClient.reasoning.addStep(input.traceId, {
        thought: input.thought,
        action: input.action,
        observation: input.observation,
      });
      return {
        message: `Step recorded.`,
        stepId: step.id,
      };
    },
  );

  ai.defineTool(
    {
      name: `neo4j/${indexId}/recordMemoryToolCall`,
      description: "Log an external tool call within a reasoning step.",
      inputSchema: z
        .object({
          traceId: z.string().describe("The ID of the reasoning trace"),
          stepId: z.string().describe("The ID of the reasoning step"),
          toolName: z.string().describe("The name of the tool called"),
          arguments: z
            .record(z.any())
            .describe("The arguments passed to the tool"),
          result: z
            .any()
            .optional()
            .describe("The result returned by the tool"),
          status: z
            .enum(["success", "error"])
            .optional()
            .describe("The outcome status"),
          error: z
            .string()
            .optional()
            .describe("The error message if status is 'error'"),
        })
        .strict(),
    },
    async (input, { context }) => {
      await authorizeStep(input.stepId, input.traceId, context);

      const tc = await memoryClient.reasoning.recordToolCall(
        input.stepId,
        input.toolName,
        input.arguments,
        {
          result: input.result,
          status: input.status as any,
          error: input.error,
        },
      );
      return {
        message: `Tool call recorded.`,
        toolCallId: tc.id,
      };
    },
  );

  ai.defineTool(
    {
      name: `neo4j/${indexId}/completeReasoningTrace`,
      description: "Complete a reasoning trace with a final outcome.",
      inputSchema: z
        .object({
          traceId: z.string().describe("The ID of the trace to complete"),
          outcome: z.string().describe("A summary of the final result"),
          success: z
            .boolean()
            .describe("Whether the task was successfully resolved"),
        })
        .strict(),
    },
    async (input, { context }) => {
      await authorizeTrace(input.traceId, context);

      await memoryClient.reasoning.completeTrace(input.traceId, {
        outcome: input.outcome,
        success: input.success,
      });
      return `Trace ${input.traceId} completed.`;
    },
  );
}
