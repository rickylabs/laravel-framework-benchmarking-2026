import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const encoreBin = process.env.ENCORE_BIN || "encore";
const root = process.cwd();

const rawOpenApi = execFileSync(encoreBin, ["gen", "client", "--lang=openapi"], {
  cwd: root,
  encoding: "utf8",
  maxBuffer: 16 * 1024 * 1024,
});

const spec = JSON.parse(rawOpenApi);
spec.info = {
  ...(spec.info || {}),
  title: "Chirper Enterprise API (Encore.ts v1.58.10)",
  version: "1.0.0",
};

spec.components = spec.components || {};
spec.components.schemas = spec.components.schemas || {};

if (!spec.components.schemas.ChirpDTO && spec.components.schemas["shared.ChirpDTO"]) {
  spec.components.schemas.ChirpDTO = spec.components.schemas["shared.ChirpDTO"];
}
if (!spec.components.schemas.ErrorEnvelope) {
  spec.components.schemas.ErrorEnvelope = {
    type: "object",
    required: ["code", "message"],
    properties: {
      code: { type: "string" },
      message: { type: "string" },
    },
  };
}

spec.components.securitySchemes = spec.components.securitySchemes || {
  BearerAuth: {
    type: "http",
    scheme: "bearer",
    bearerFormat: "token",
  },
};

spec.paths = spec.paths || {};
if (!spec.paths["/api/v1/stream/chirps"]) {
  spec.paths["/api/v1/stream/chirps"] = {
    get: {
      operationId: "GET:chirps.streamChirps",
      summary: "Authorized SSE feed of newly created chirps with Last-Event-ID / ?after= resume",
      security: [{ BearerAuth: [] }],
      parameters: [
        {
          name: "after",
          in: "query",
          required: false,
          schema: { type: "integer", minimum: 0 },
        },
        {
          name: "Last-Event-ID",
          in: "header",
          required: false,
          schema: { type: "string" },
        },
      ],
      responses: {
        "200": {
          description: "Server-Sent Events stream (text/event-stream)",
          content: {
            "text/event-stream": {
              schema: { type: "string" },
            },
          },
        },
        "401": {
          description: "Unauthorized or revoked bearer token",
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/ErrorEnvelope" },
            },
          },
        },
      },
    },
  };
}

fs.writeFileSync(path.join(root, "openapi.json"), JSON.stringify(spec, null, 2) + "\n");

const genDir = path.join(root, "generated-client");
fs.mkdirSync(genDir, { recursive: true });
execFileSync(
  encoreBin,
  ["gen", "client", "--lang=typescript", "--output", path.join(genDir, "client.ts")],
  { cwd: root, stdio: "inherit" },
);

console.log(`Generated openapi.json and ${path.join(genDir, "client.ts")}`);
