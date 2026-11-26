# Routier

[![npm version](https://img.shields.io/npm/v/routier?style=flat-square)](https://www.npmjs.com/package/routier)
[![CI](https://img.shields.io/github/actions/workflow/status/FHX23/Routier/ci.yml?branch=main&style=flat-square&label=CI)](https://github.com/FHX23/Routier/actions/workflows/ci.yml)
[![node](https://img.shields.io/node/v/routier?style=flat-square)](https://nodejs.org)
[![license](https://img.shields.io/badge/license-ISC-blue?style=flat-square)](./LICENSE)

**Routier** scans the source code of your API and generates ready-to-import **OpenAPI 3**, **Postman** and **Insomnia** collections — no decorators, annotations or running server required.

It supports **Next.js** (App Router and Pages Router), **Express**, **Fastify**, **NestJS** and **GraphQL** schemas, and infers authentication (Bearer tokens and cookie sessions), query parameters, request bodies and response schemas from your Zod, Joi, Yup, Valibot, TypeBox and JSON Schema validators, DTOs, TypeScript types or simply from your handlers.

[Leer en español](./README.es.md)

```text
$ npx routier export --base-url http://localhost:3000

●  12 REST endpoints, 4 GraphQL operations
◆  Written routier-exports/routier-openapi.json
◆  Written routier-exports/routier-postman.json
◆  Written routier-exports/routier-insomnia.json
```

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
| **Next.js** | `app/**/route.ts` handlers, `pages/api/**` (methods inferred from `req.method` checks), route groups, dynamic and catch-all segments, `export { handler as GET }`, `export const { GET, POST } = handlers` | sessions from next-auth (`auth()`, `getServerSession`), better-auth, Clerk, Supabase and Lucia, also through helper functions and `middleware.ts`/`proxy.ts`; `req.headers.get()`, `headers()` | `searchParams.get()`, `req.query` | `await req.json()` validated with Zod, Yup or Valibot, typed (`as T`, `: T`), destructured or passed to server actions; `formData()` (multipart) and `text()` | `NextResponse<T>` return types, `NextResponse.json()` / `Response.json()` status codes and typed/literal payloads, `204` responses |
| **Express** | `app.get()`, `router.post()`, `router.route('/x').get().post()`, nested `app.use('/prefix', router)` across ESM and CommonJS files, chained anonymous routers (`Router().use(...)`) and routes mounted from arrays | auth middlewares (`requireAuth`, `passport.authenticate`, `auth.optional`…), `req.session`, `req.get()`, `req.header()` | `req.query`, also when passed to services | validator middlewares with Zod, Joi, Yup or Valibot (`validate({ body, query })`), `req.body` usage, multer uploads | `Response<T>` generics, `res.status(code).json()`, literal JSON objects, `res.sendStatus()` |
| **Fastify** | `fastify.get()`, `fastify.route({ method, url })`, `register(plugin, { prefix })`, inline plugins, `@fastify/autoload` (including `autohooks`) | `onRequest` / `preHandler` hooks, `addHook` with auth functions or session checks | `schema.querystring`, `request.query` | `schema.body` with JSON Schema, TypeBox, Zod, Joi, Yup or Valibot; multipart uploads | `schema.response` (`200`, `201`, `2xx`, `400`…), `reply.code()` / `reply.status()` |
| **NestJS** | `@Controller` + `@Get/@Post/…`, `setGlobalPrefix` (also from configuration defaults and with `exclude`), URI versioning and `@Version` | `@UseGuards(AuthGuard)`, `@ApiBearerAuth`, `@Public()` opt-out, `consumer.apply(AuthMiddleware).forRoutes(...)`, `@Headers('x')` | `@Query('x')`, `@Query() dto`, `@Query() query` followed into services | `@Body() dto` with class-validator DTOs, `PartialType`/`PickType`/`OmitType`, `ZodValidationPipe`, `FileInterceptor` uploads | `@Api*Response` / `@ApiResponse`, `@HttpCode`, controller return types (`Promise<Dto>`) |
| **GraphQL** | `.graphql` / `.gql` files and static `gql` / `typeDefs` templates, `extend type`, custom root types | — | — | variables generated for scalars, enums and input objects | selection sets built from schema return types |

Zod support covers Zod 3 and 4 (including named imports such as `import { object, string } from 'zod'`): nested objects, arrays, enums, literals, unions, records, `z.email()`/`z.uuid()`/`z.url()`, `.optional()`, `.nullable()`, `.default()`, `.extend()`, `.pick()`, `.omit()`, `.partial()`, and schemas imported from other files (relative paths, `tsconfig.json` `paths`/`baseUrl` aliases and `@/`). Joi (`Joi.object().keys(...)`), Yup (`yup.object({...})`, named imports and `InferType<typeof schema>`), Valibot (`v.object({...})`, `v.pipe(...)`, `v.parse(...)` and `v.InferInput<typeof schema>`) and TypeBox (`Type.Object(...)`, `Static<typeof schema>`) are interpreted too, as are TypeScript types such as `Partial<Omit<T, 'id'>>`, `z.infer<typeof schema>` and Prisma enums.

Example bodies respect the validations Routier finds (`min`/`max`, regular expressions, formats, enums and defaults, also from class-validator decorators such as `@Min` or `@Matches`), so the generated requests pass the server's validation without editing: for example, a Chilean RUT pattern produces `1.111.111-1` and `price: z.number().min(100)` produces `100`. Allow-lists checked in the handler (`if (!PLANS.includes(plan))`) are documented as enums too.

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
| `--framework <name>` | `auto`, `next`, `express`, `fastify` or `nestjs` | `auto` |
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
| `--framework <name>` | `auto`, `next`, `express`, `fastify` or `nestjs` | `auto` |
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

Also exported: `diffOpenAPI`, `formatDiffMarkdown`, `scanNextRoutes`, `scanExpressRoutes`, `scanFastifyRoutes`, `scanNestRoutes`, `scanGraphQLSchema`, `parseOpenAPI`, `generateInsomniaExport`, `writeExports`, `loadConfig`, `resolveConfig`, `validateConfig`, `detectFrameworks` and all the TypeScript types (`ScanResult`, `Endpoint`, `JsonSchema`, `ApiDiffResult`, …).

## Limitations

Routier reads your code statically and never executes it, so it only sees what is written literally:

- Routes whose paths are built at runtime (`app.get(prefix + '/x')`, route tables loaded from other modules or generated dynamically) are skipped. Literal arrays walked with `forEach` are supported.
- Validation libraries other than Zod, Joi, Yup, Valibot, TypeBox, class-validator and JSON Schema (for example ArkType or Superstruct) are not interpreted; Routier then falls back to the fields your handler reads.
- GraphQL operations are read from SDL. Code-first schemas (NestJS `@Resolver`, Pothos, TypeGraphQL…) are only picked up if the generated `.graphql` file is committed.
- Example values satisfy the declared validations but are not real data: IDs of existing records, unique values and custom `refine()` rules still need to be filled in by hand.

If Routier misses a pattern you use, please [open an issue](https://github.com/FHX23/Routier/issues/new/choose) with a small snippet.

## Roadmap

- [x] Next.js App Router and Pages Router
- [x] GraphQL schemas (SDL)
- [x] OpenAPI 3, Postman and Insomnia exporters
- [x] `routier.json` configuration
- [x] Auth, headers, query params and Zod body inference
- [x] Express, Fastify and NestJS
- [x] Joi and TypeBox schemas, cookie sessions and bodies without validation libraries
- [x] Yup and Valibot schemas
- [x] Response schemas
- [x] GitHub Action that keeps collections up to date and reports API changes in pull requests

## Contributing

Contributions are welcome! See [CONTRIBUTING.md](./CONTRIBUTING.md) for the development setup and guidelines.

## License

[ISC](./LICENSE) © Matias Arenas (FHX23)
