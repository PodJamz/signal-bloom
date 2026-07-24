import Fastify from "fastify";
import cors from "@fastify/cors";
import { z } from "zod";
import { rigStateSchema } from "../shared/contracts";
import { createLocalProposal } from "../shared/tone-catalog";

const app = Fastify({ logger: { redact: ["req.body.prompt", "req.headers.authorization"] } });
await app.register(cors, { origin: false });

const bodySchema = z.object({
  prompt: z.string().min(2).max(2_000),
  rig: rigStateSchema
});

app.get("/health", async () => ({ ok: true, service: "signal-bloom-tone-api" }));
app.post("/v1/proposals", {
  config: { rateLimit: { max: 20, timeWindow: "1 minute" } }
}, async (request, reply) => {
  const parsed = bodySchema.safeParse(request.body);
  if (!parsed.success) return reply.code(400).send({ error: "invalid_request" });
  return createLocalProposal(parsed.data.prompt, parsed.data.rig);
});

await app.listen({ host: "127.0.0.1", port: Number(process.env.PORT ?? 8787) });
