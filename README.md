# Routier

[![npm version](https://img.shields.io/npm/v/routier?style=flat-square)](https://www.npmjs.com/package/routier)
[![CI](https://img.shields.io/github/actions/workflow/status/FHX23/Routier/ci.yml?branch=main&style=flat-square&label=CI)](https://github.com/FHX23/Routier/actions/workflows/ci.yml)
[![node](https://img.shields.io/node/v/routier?style=flat-square)](https://nodejs.org)
[![license](https://img.shields.io/badge/license-ISC-blue?style=flat-square)](./LICENSE)

**Routier** scans the source code of your API and generates ready-to-import **OpenAPI 3**, **Postman** and **Insomnia** collections — no decorators, annotations or running server required.

It supports **Next.js** (App Router, Pages Router and Payload CMS collections), **Express**, **Fastify**, **NestJS**, **Astro** (`APIRoute`) and **GraphQL** schemas, and infers authentication (Bearer tokens, cookie sessions and per-operation GraphQL resolver guards), query parameters, request bodies and response schemas from your Zod, Joi, Yup, Valibot, TypeBox, `fluent-json-schema` and JSON Schema validators, DTOs, Mongoose models, TypeScript types or simply from your handlers.

[Leer en español](./README.es.md)

```text
$ npx routier export --base-url http://localhost:3000

●  12 REST endpoints, 4 GraphQL operations
◆  Written routier-exports/routier-openapi.json
◆  Written routier-exports/routier-postman.json
◆  Written routier-exports/routier-insomnia.json
```

### Highlights

- **Zero execution**: 100% static TypeScript & JavaScript analysis — never imports, evaluates or starts your server.
- **OpenAPI 3 as single source of truth**: Postman and Insomnia collections are derived from the generated OpenAPI document.
- **Validation-ready examples**: generated request bodies and query parameters follow `min`/`max`, regex, format, enum and decorator rules.
- **Contract diffing & CI**: built-in `routier diff` and composite GitHub Action (`FHX23/Routier`) catch breaking API changes in pull requests.
- **Lightweight footprint**: only 5 runtime dependencies, Node.js `>=22.12`.

## Contents

- [Installation](#installation)
- [Quick start](#quick-start)
- [What Routier detects](#what-routier-detects)
- [CLI reference](#cli-reference)
- [Configuration file](#configuration-file)
- [GitHub Action](#github-action)
- [Using Routier as a library](#using-routier-as-a-library)
- [Limitations](#limitations)
- [Roadmap](#roadmap)
- [Contributing](#contributing)

## Installation

Routier requires **Node.js 22.12 or newer**.

```bash
# Run it once without installing
npx routier scan

# Or add it to your project
npm install --save-dev routier
pnpm add -D routier

# Or install it globally
npm install -g routier
```

## Quick start

From the root of your project:

```bash
# 1. See what Routier finds
routier scan

# 2. Generate the collections
routier export --base-url http://localhost:3000
```

The files are written to `./routier-exports` inside the scanned project:

| File | Import it into |
| --- | --- |
| `routier-openapi.json` | Swagger UI, Redoc, Bruno, Hoppscotch, Scalar, Postman, Insomnia… |
| `routier-postman.json` | Postman → **Import** → select the file |
| `routier-insomnia.json` | Insomnia → **Import** → select the file |

The collections include a `baseUrl` variable, a `token` variable for requests that need `Authorization: Bearer …` and a `session` variable for cookie-based sessions (sent as a `Cookie` header with the right cookie name), so you only fill them in once. Required query parameters are enabled with a valid example value; optional ones are included but disabled, ready to be switched on.

## What Routier detects

The framework is detected from your `package.json`. Use `--framework` to force one.

| | Routes | Auth & headers | Query params | Request body | Responses |
| --- | --- | --- | --- | --- | --- |
| **Next.js** | `app/**/route.{ts,tsx,js,jsx,mjs}` handlers, `pages/api/**` (methods and local helper calls scoped per `req.method` / `switch (method)` / negative guards, verb-named defaults and 1-hop handler delegation), direct `middleware.ts`/`proxy.ts` endpoints, route groups, dynamic and catch-all segments, `export { handler as GET }`, `export const { GET, POST } = handlers`, plus Payload CMS collections, globals and custom `endpoints` from `payload.config.*` or `PAYLOAD_CONFIG_PATH` | sessions from next-auth (`auth()`, `getServerSession`, negative vs inverse `getToken` guards), better-auth, Clerk, Supabase, Lucia and Payload CMS (`payload.auth()`, collection `access` rules → `payload-token`), also through helper functions, `middleware.ts`/`proxy.ts` (including glob allowlists `*` / `**` and `next.config.*` rewrite inheritance); `req.headers.get()`, `headers()` | `searchParams.get()`, `Object.fromEntries(searchParams)` schemas, `req.query` | `await req.json()` (`POST`, `PUT`, `PATCH`, `DELETE`) validated with Zod (including 2-arg validation helpers), Yup or Valibot, typed (`as T`, `: T`), imperative TS validators, destructured or passed to server actions; `formData()` (multipart, keeping `as string`/numeric casts as strings), Payload collection fields and `text()` | `NextResponse<T>` return types, `NextResponse.json()` / `Response.json()` / `new NextResponse()` (including `200`, ternary/variable status codes, spreads, template literals, and cross-file response wrappers), `204` responses |
| **Astro** | `src/pages/**` `APIRoute` endpoints (`GET`, `POST`, `PUT`, `PATCH`, `DELETE`, `DEL`, `ALL` split by `request.method` branch, plus Astro v2 lowercase handlers `get`, `post`, `del`…), dynamic and catch-all segments | `@supabase/ssr` (`createServerClient`, `.auth.getUser()`), direct `cookies.get(...)` + `401` guards, `request.headers.get()` | `url.searchParams.get()` | `await request.json()` / `await context.request.json()` (`POST`, `PUT`, `PATCH`, `DELETE`) with Zod, imperative TS validators (`ValidationResult<T>`), typed casts or field reads; `formData()` and `text()` | `new Response()` / `Response.json()` and cross-file response helpers (including default status parameters and `204`) |
| **Express** | `app.get()`, `router.post()`, chained `.use()` / `.method()` / `.route('/x').get().post()`, nested `app.use('/prefix', router)` across ESM and CommonJS files, inline/chained `Router().use(...)` and routes mounted from arrays | auth middlewares (`requireAuth`, `passport.authenticate`, `auth.optional`…), `express-session` guards (`req.session.*` + `401`), Passport cookie-JWT strategies (including 1-level wrappers), `req.get()`, `req.header()` | `req.query` (and destructured `const { a } = req.query`), also when passed to services | validator middlewares with Zod, Joi, Yup or Valibot (`validate({ body, query })`), `req.body` usage (`POST`, `PUT`, `PATCH`, `DELETE`, isolated from pre-handler middleware reads), Mongoose model fallback (`Model.create`, `new Model`), wrapped/curried multer & `req.file`/`req.files` | `Response<T>` generics, `res.status(code).json()` (including `200`, ternary/variable status), `res.send()`, `res.sendFile()`, `res.writeHead()`, literal/spread JSON objects, `res.sendStatus()`, cross-file response helpers |
| **Fastify** | `fastify.get()`, `fastify.route({ method, url \| path })` (including `options.prefix + '...'`), `register(plugin, { prefix })`, inline plugins, `@fastify/autoload` (`dirNameRoutePrefix: false`, `autohooks`), `@fastify/under-pressure` `exposeStatusRoute` and `mercurius` `/graphql` | `onRequest` / `preHandler` hooks (including optional hooks as optional bearer security), `addHook` with auth functions or session checks | `schema.querystring`, `request.query` | `schema.body` (`POST`, `PUT`, `PATCH`, `DELETE`) with JSON Schema, `fluent-json-schema`, TypeBox (`Type.Object`, `Type.Intersect`), Zod, Joi, Yup or Valibot; multipart uploads | `schema.response` (`200`, `201`, `2xx`, `400`…), `reply.code()` / `reply.status()` |
| **NestJS** | `@Controller` + `@Get/@Post/…`, `setGlobalPrefix` (also from `ConfigService.get(key, defaultValue)`, config defaults and `exclude`), URI versioning and `@Version` | `@UseGuards(AuthGuard)` (including `OptionalJwtAuthGuard` as optional bearer security, prioritized before `@ApiBearerAuth`), `@ApiBearerAuth`, `@Public()` opt-out, `applyDecorators(...)` composite decorators, `consumer.apply(AuthMiddleware).forRoutes(...)`, `@Headers('x')` | `@Query('x')` (preserving types, optionality and `Parse*Pipe`), `@Query() dto`, `@Query() query` followed into services | `@Body() dto` (`POST`, `PUT`, `PATCH`, `DELETE`) with class-validator DTOs, `PartialType`/`PickType`/`OmitType`, `ZodValidationPipe`, `FileInterceptor` uploads | `@Api*Response` / `@ApiResponse`, `@HttpCode` (including `301`/`302`/`303`/`307`/`308`), controller and 1-hop service return types (`Promise<Dto>`) |
| **GraphQL** | `.graphql` / `.gql` files and static `gql` / `typeDefs` templates, `extend type`, custom root types | endpoint-level auth plus per-operation resolver HOF wrappers (`requireAuth`, `requireRole`…) and inline context guards | — | variables generated for scalars, enums and input objects | selection sets built from schema return types |

Zod support covers Zod 3 and 4 (including named imports such as `import { object, string } from 'zod'`): nested objects, arrays, enums (including 2-arg `z.enum(..., { error })`), literals, unions (including 2-arg `z.union(..., { error })`), records, `z.email()`/`z.uuid()`/`z.url()`, `.optional()`, `.nullable()`, `.nullish()`, `.default()`, `.extend()`, `.pick()`, `.omit()`, `.partial()`, imported numeric constants in `.min()`/`.max()`, nested generics (`<Record<string, unknown>>`), and schemas imported from other files (relative paths, `tsconfig.json` `paths`/`baseUrl` aliases and `@/`). Joi (`Joi.object<T>().keys(...)`, `.valid(...CONST_ARRAY)` spreads, destructured `body`/`query`), Yup (`yup.object({...})`, named imports and `InferType<typeof schema>`), Valibot (`v.object({...})`, `v.pipe(...)`, `v.parse(...)` and `v.InferInput<typeof schema>`), TypeBox (`Type.Object(...)`, `Type.Intersect(...)`, `Static<typeof schema>`) and `fluent-json-schema` (`S.object().prop(...)`) are interpreted too, as are TypeScript types such as `Partial<Omit<T, 'id'>>`, `z.infer<typeof schema>`, and Prisma enums (both const enums and `prisma/schema.prisma` fallback for `@prisma/client` imports). Deeply nested or self-referencing object/array schemas stop cleanly with valid non-null fallbacks at maximum depth. In monorepos whose root `package.json` omits `name`/`version`, exported OpenAPI metadata falls back to the scanned subproject's `package.json`.

Example bodies respect the validations Routier finds (`min`/`max`, numeric underscore separators like `10_000_000`, regular expressions, formats, enums, defaults and `@ApiProperty({ example })`, plus class-validator decorators such as `@Min`, `@Matches`, `@IsIn`, `@ArrayMaxSize`, `@IsHexadecimal`, `@Equals` and `{ each: true }`), so the generated requests pass the server's validation without editing: for example, a Chilean RUT pattern produces `1.111.111-1` and `price: z.number().min(100)` produces `100`. Allow-lists checked in the handler (`if (!PLANS.includes(plan))`) are documented as enums too.

Example of what Routier produces from a Next.js handler:

```ts
// app/api/posts/[id]/route.ts
import { updatePostSchema } from '@/lib/schemas';

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = req.headers.get('authorization');
  const data = updatePostSchema.parse(await req.json());
  // ...
}
```

```jsonc
// routier-openapi.json (excerpt)
"/api/posts/{id}": {
  "parameters": [{ "name": "id", "in": "path", "required": true, "schema": { "type": "string" } }],
  "patch": {
    "operationId": "patchApiPostsById",
    "tags": ["posts"],
    "security": [{ "bearerAuth": [] }],
    "requestBody": {
      "content": {
        "application/json": {
          "schema": { "type": "object", "properties": { "title": { "type": "string" }, "email": { "type": "string", "format": "email" } } },
          "example": { "title": "string", "email": "user@example.com" }
        }
      }
    }
  }
}
```

## CLI reference

### `routier scan`

Lists the endpoints and GraphQL operations found in a project.

| Option | Description | Default |
| --- | --- | --- |
| `--cwd <path>` | Project directory | `.` |
| `--framework <name>` | `auto`, `next`, `express`, `fastify`, `nestjs` or `astro` | `auto` |
| `--graphql-schema <path>` | Explicit GraphQL schema file | auto-detected |
| `--exclude <globs...>` | Glob patterns to skip | — |
| `--json` | Print the raw result as JSON (useful in scripts and CI) | — |
| `--no-interactive` | Never prompt to create `routier.json` | — |

### `routier export`

Generates the output files. Accepts every `scan` option except `--json`, plus:

| Option | Description | Default |
| --- | --- | --- |
| `--format <format>` | `all`, `openapi`, `postman` or `insomnia` | `all` |
| `--out <path>` | Output directory, relative to `--cwd` | `./routier-exports` |
| `--base-url <url>` | Base URL for requests | `{{baseUrl}}` variable |
| `--group-by <mode>` | Collection folders: `type` (REST / GraphQL), `method`, `path` or `none` | `type` |
| `--sort <mode>` | `alpha` or `none` | `alpha` |

### `routier diff`

Compares a baseline OpenAPI specification against a live scan of the project (or against another OpenAPI file) and classifies contract changes into **breaking** and **non-breaking**.

| Option | Description | Default |
| --- | --- | --- |
| `--cwd <path>` | Project directory | `.` |
| `--base <file>` | Baseline OpenAPI JSON file | `<out>/routier-openapi.json` |
| `--head <file>` | Target OpenAPI JSON file (omit to scan source code) | live scan |
| `--framework <name>` | `auto`, `next`, `express`, `fastify`, `nestjs` or `astro` | `auto` |
| `--graphql-schema <path>` | Explicit GraphQL schema file | auto-detected |
| `--exclude <globs...>` | Glob patterns to skip | — |
| `--format <format>` | `text`, `markdown` or `json` | `text` |
| `--json` | Shorthand for `--format json` | — |
| `--fail-on-breaking` | Exit with code `1` if breaking changes are detected | — |
| `--fail-on-changes` | Exit with code `1` if any API drift/change is detected | — |

Examples:

```bash
routier export --format openapi
routier export --framework express --cwd ./apps/api
routier export --format postman --group-by method --out ./collections
routier scan --json > routes.json
routier diff --fail-on-breaking
routier diff --base ./main-openapi.json --format markdown >> "$GITHUB_STEP_SUMMARY"
```

## Configuration file

Instead of repeating flags, create a `routier.json` in the project root. Every key is optional and CLI flags always take precedence:

```json
{
  "$schema": "./node_modules/routier/schema.json",
  "framework": "auto",
  "out": "./routier-exports",
  "baseUrl": "http://localhost:3000",
  "format": "all",
  "groupBy": "type",
  "sort": "alpha",
  "graphqlSchema": "./schema.graphql",
  "exclude": ["**/mocks/**", "**/temp/**"]
}
```

When you run Routier in an interactive terminal with no flags and no `routier.json`, it offers to create the file for you. Pass `--no-interactive` (or run it in CI) to skip the prompt.

## GitHub Action

Routier ships as a composite GitHub Action that regenerates your collections, compares the pull request against the base branch's `routier-openapi.json`, writes a report to the workflow summary and posts (or updates) a single comment on the pull request:

```yaml
# .github/workflows/api-contract.yml
name: API Contract

on:
  pull_request:

permissions:
  contents: read
  pull-requests: write

jobs:
  api-diff:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: 0

      - uses: FHX23/Routier@v1.0.0
        with:
          format: all
          fail-on-breaking: 'true'
          comment-on-pr: 'true'
```

Key inputs: `cwd`, `framework`, `format` (`all`, `openapi`, `postman`, `insomnia` or `none`), `out`, `base-openapi`, `comment-on-pr`, `fail-on-breaking`, `fail-on-changes` and `auto-commit` (`'true'` to commit regenerated collections back to the PR branch; requires `contents: write`). Outputs: `has-changes`, `has-breaking-changes`, `breaking-count`, `non-breaking-count`, `openapi-file` and `markdown-file`.

## Using Routier as a library

```ts
import { scanProject, generateOpenAPI, generatePostmanCollection } from 'routier';

const scan = await scanProject({ cwd: './my-api', framework: 'auto' });
const openapi = generateOpenAPI(scan, { baseUrl: 'https://api.example.com', title: 'My API' });
const postman = generatePostmanCollection(openapi, { baseUrl: 'https://api.example.com', groupBy: 'method' });
```

Also exported: `diffOpenAPI`, `formatDiffMarkdown`, `scanNextRoutes`, `scanExpressRoutes`, `scanFastifyRoutes`, `scanNestRoutes`, `scanAstroRoutes`, `scanGraphQLSchema`, `parseOpenAPI`, `generateInsomniaExport`, `writeExports`, `loadConfig`, `resolveConfig`, `validateConfig`, `detectFrameworks` and all the TypeScript types (`ScanResult`, `Endpoint`, `JsonSchema`, `ApiDiffResult`, …).

## Limitations

Routier reads your code statically and never executes it, so it only sees what is written literally:

- Frameworks outside the five supported adapters (Next.js, Express, Fastify, NestJS, Astro) — such as Hono, Koa, Nuxt or SvelteKit — are skipped cleanly when declared in `package.json`. Next.js Server Actions (`"use server"`) and WebSocket gateways are also out of scope.
- Routes whose paths are built at runtime (`app.get(prefix + '/x')`, route tables loaded from other modules or generated dynamically) are skipped. Literal arrays walked with `forEach` and Payload CMS collections declared in `payload.config.*` are supported.
- Validation libraries other than Zod, Joi, Yup, Valibot, TypeBox, `fluent-json-schema`, class-validator and JSON Schema (for example ArkType or Superstruct) are not interpreted directly; Routier then falls back to TypeScript return types on imperative validators, Mongoose schemas or the fields your handler reads.
- GraphQL operations are read from SDL (with endpoint-level and resolver HOF/inline auth). Code-first schemas (NestJS `@Resolver`, Pothos, TypeGraphQL…) are not inferred unless a `.graphql` file or static `gql` template is present.
- Example values satisfy the declared validations but are not real data: IDs of existing records, unique values and cross-field `refine()` / `superRefine()` rules still need to be filled in by hand.

If Routier misses a pattern you use, please [open an issue](https://github.com/FHX23/Routier/issues/new/choose) with a small snippet.

## Roadmap

Core REST, GraphQL, diffing, schema inference and CI support shipped in **v1.0.0** (see [CHANGELOG.md](./CHANGELOG.md)). Next milestones focus on deeper static resolution and additional protocols:

- [ ] Static resolution of template-interpolated GraphQL SDL modules (`${...}`)
- [ ] Cross-file Express factory / DI router prefix tracing (`createApp({ router })`)
- [ ] Additional framework adapters (Hono, SvelteKit, Koa)
- [ ] AsyncAPI export for WebSockets and Socket.IO gateways
- [ ] Optional inventory-only mode for Next.js Server Actions (`"use server"`)
- [ ] Cross-field example heuristics (matching confirmation fields and numeric ranges)

## Contributing

Contributions are welcome! See [CONTRIBUTING.md](./CONTRIBUTING.md) for the development setup and guidelines.

## License

[ISC](./LICENSE) © Matias Arenas (FHX23)
