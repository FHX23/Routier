# Changelog

All notable changes to this project are documented here. The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project follows [Semantic Versioning](https://semver.org/).

## 1.0.0 - Unreleased

This release was driven by testing Routier against nine real projects (three private Next.js applications and six public Express, Fastify, NestJS and Next.js repositories), comparing its output with endpoint lists written by hand and sending every generated request to the running applications with Newman (Postman) and Insomnia's importer.

### Added

- **Astro `APIRoute` adapter (`scanAstroRoutes`)**: detects `src/pages/**` endpoints (`GET`, `POST`, `PUT`, `PATCH`, `DELETE`, `DEL`, `ALL` branches split by `request.method`, and Astro v2 lowercase handlers `get`, `post`, `del`… plus `await context.request.json()`), `@supabase/ssr` / `cookies.get(...)` session guards, imperative TypeScript validator return shapes (`ValidationResult<T>`), parameterized TypeScript generics and cross-file Fetch response helpers.
- **Payload CMS collection and global route synthesis**: reads `payload.config.*` (including `src/payload/payload.config.*` and `PAYLOAD_CONFIG_PATH` scripts) in Next.js projects to synthesize CRUD, `upload` (`multipart/form-data`), `auth` (`/login`, `/logout`, `/me`, `/refresh-token`), `/globals/*` and custom `endpoints` REST routes with `payload-token` security derived from `access` rules, without overriding explicit App/Pages Router handlers.
- Fastify: `fluent-json-schema` (`S.object().prop(...)`), `Type.Intersect([...])`, `@fastify/autoload` `dirNameRoutePrefix: false`, `options.prefix + '...'` route path concatenations, optional auth hooks (`authenticate_optional`), `@fastify/under-pressure` `exposeStatusRoute` and `mercurius` `/graphql` endpoint detection.
- Next.js: isolated Pages Router per-method local helpers under `switch (method)`, negative single-method guards (`req.method !== 'GET'`), verb-named default handlers, 1-hop Pages Router handler delegation, direct HTTP endpoints in `middleware.ts` / `proxy.ts`, `next.config.*` `rewrites` public allowlist inheritance, multi-segment `**` globs, inverse `getToken` redirect detection, 2-argument validation helpers (`validateWithSchema(schema, req.body)`), and `Object.fromEntries(searchParams)` query schemas.
- **Mongoose model fallback**: infers JSON request body schemas from `new mongoose.Schema({ ... })` when Express/Node handlers pass `req.body` directly into `Model.create(...)`, `new Model(...)` or `Model.findByIdAndUpdate(...)`.
- **GraphQL per-operation resolver auth**: infers HOF wrappers (`requireAuth`, `requireRole`…) and inline context guards on `Query` / `Mutation` resolvers, preserves them through OpenAPI (`x-routier-graphql-operations` and `components.securitySchemes`), emits operation-specific auth headers (including `disabled` optional headers) in Postman and Insomnia, and classifies auth changes in `routier diff`.
- **Request bodies without a validation library**: bodies are inferred from TypeScript types (`as T`, `: T`, `let x: T`), generic validator return types (`ValidationResult<T>`), destructuring (with defaults), the fields a handler reads, Mongoose models, and by following the body into server actions and services two levels deep.
- **Cookie sessions**: next-auth v4/v5, better-auth, Clerk, Supabase, Lucia, Payload CMS (`payload.auth()` → `payload-token`), Express `express-session` guard middlewares (`req.session.*` + `401`), and Passport cookie-JWT strategies (`ExtractJwt` / cookie extractors, including 1-level wrapper functions), alongside helper functions, Next.js `middleware.ts`/`proxy.ts` (with its matcher and public paths) and Fastify autohooks. They are documented as OpenAPI cookie security schemes and sent as a `Cookie` header with a `session` variable in Postman and Insomnia.
- **Joi, Yup, Valibot and TypeBox** schemas (including named imports, `Joi.object<T>()` generics, `.valid(...CONST_ARRAY)` spreads, destructured `req.body`/`req.query`, `schema.validate(body)`, `v.parse(schema, body)`, `InferType<typeof schema>`, `v.InferInput<typeof schema>` and `Static<typeof schema>`), validator middlewares (`validate({ body, query })`) and schemas imported through `require`, `module.exports`, re-exports and `tsconfig.json` `paths` / `baseUrl` aliases (with JSONC and `extends`).
- **`schema.json`** published with the package (`routier/schema.json`) for `routier.json` autocompletion, and full library exports (`scanExpressRoutes`, `scanFastifyRoutes`, `scanNestRoutes`, `resolveConfig`, `validateConfig`).
- **Response schemas and status codes**: inferred from Fastify `schema.response`, NestJS `@Api*Response` / `@HttpCode` (including `301`/`302`/`303`/`307`/`308` redirects) and controller return types (`Promise<Dto>`), Next.js `NextResponse<T>`, `NextResponse.json()` / `new NextResponse()`, and Express `Response<T>`, `res.status(code).json()`, `res.send()`, `res.sendFile()`, `res.writeHead()` and `res.sendStatus()` (including explicit `200`, ternary/variable status codes, template literals, object spreads, deterministic primitives and cross-file response helpers), documented in OpenAPI `responses` and exported as saved example responses in Postman.
- **`routier diff` command and `diffOpenAPI` / `formatDiffMarkdown` API**: compares OpenAPI specifications (or a saved baseline against a live code scan) to report breaking and non-breaking contract changes across endpoints, authentication, query/header parameters, request bodies, `2xx` responses and GraphQL operations in text, Markdown or JSON, with `--fail-on-breaking` and `--fail-on-changes` CI gates.
- **Official GitHub Action (`action.yml`)**: keeps OpenAPI, Postman and Insomnia collections up to date in CI, writes API contract diffs to the workflow summary, posts/updates a sticky pull request comment and supports `fail-on-breaking`, `fail-on-changes` and `auto-commit`.
- **Uploads & `DELETE` bodies**: `DELETE` request bodies across Next.js, Express, Fastify, NestJS and OpenAPI; `multipart/form-data` bodies from `formData()` (keeping `as string`/numeric casts as strings), wrapped/curried multer middlewares, `req.file`/`req.files`, `@fastify/multipart` and NestJS `FileInterceptor`; `text/plain` bodies from `req.text()`.
- Express: chained `.use()` / `.method()` / `.route()` mounts, chained anonymous routers (`Router().use(a).use(b)`, `export default Router().use('/api', api)`), inline chained `Router()`, mounts declared in arrays walked with `forEach`, and optional auth (`auth.optional`).
- NestJS: global prefix from `ConfigService.get(key, defaultValue)`, config defaults and `exclude` lists, optional auth (`OptionalJwtAuthGuard` prioritized before `@ApiBearerAuth`), composite decorators via `applyDecorators(...)`, auth from `consumer.apply(AuthMiddleware).forRoutes(...)`, inline `@Query('x')` type/pipe (`ParseIntPipe`, `ParseBoolPipe`, `ParseUUIDPipe`) and optionality merged into `querySchema`, `@Query()`/`@Body()` objects followed into injected services, and 1-hop service return type inference (`return this.service.method()`).
- Query parameters read by services (`getArticles(req.query)` → `query.tag`).
- GraphQL: GET endpoints, the endpoint's authentication on every operation, and realistic values for custom scalars (`DateTime`, `JSON`, `UUID`...) and `String` arguments/input fields (`email`, `password`, `url`...).
- TypeScript utility types (`Partial`, `Omit`, `Pick`, `Required`), parameterized generic interfaces/types, inline object types, `z.infer<typeof schema>`, Prisma 7 const enums, `(typeof CONST_ARRAY)[number]`, `prisma/schema.prisma` enum fallback for `@prisma/client` imports (including `@IsIn`), and literal-union casts.
- **Allow-lists checked in code become enums**: `if (!PLANS.includes(plan))`, `!ALLOWED.has(body.kind)`, `!['a', 'b'].includes(x)`, `!(x in PRICES)` and `Object.keys(PRICES).includes(x)`, with the list declared locally or imported.
- **Required query parameters**: query schemas from Joi, Zod, TypeBox, JSON Schema and NestJS `@Query()` DTOs keep their types and required fields. Required parameters are documented as `required` in OpenAPI and exported enabled, with a valid example value, in Postman and Insomnia.
- class-validator constraints (`@Min`, `@Max`, `@IsPositive`, `@MinLength`, `@MaxLength`, `@Length`, `@Matches`, `@ArrayMinSize`, `@ArrayMaxSize`, `@IsIn`, `@IsHexadecimal`, `@Equals`, `{ each: true }`) and Swagger `@ApiProperty({ example, required, enum })` are applied to DTO schemas and examples.
- Zod v4 `.nullish()`, 2-arg `z.enum(..., { error })` / `z.union(..., { error })`, nested generics (`<Record<string, unknown>>`), imported numeric constants in `.min()`/`.max()`, and numeric underscore separators (`10_000_000`).
- Monorepo subproject `package.json` metadata fallback for OpenAPI `info.title` / `info.version` when the monorepo root omits them.

### Changed

- **Example values respect the validations**: string lengths, numeric limits, formats, enums, defaults and simple regular expressions (Chilean RUT, phone numbers, password rules). Optional references (`clientId`) and `z.date()` fields are left out of examples, and end-of-range dates come after start dates.
- Optional query parameters are exported **disabled** in Postman and Insomnia instead of being sent empty.
- Setup middlewares such as `passport.initialize()` or rate limiters are no longer treated as authentication.
- When several files declare the same route (alternative controllers), the first declaration wins.
- The raw GraphQL endpoint request carries a minimal valid query.

### Fixed

- Only schemas that validate the body define it (`routeContextSchema.parse(context)` is not a body).
- Zod schemas written with named imports (`import { object, string } from 'zod'`).
- Mutually recursive helpers and self-referencing schemas no longer stall the scan.
- A named schema reached first through a deep path could be cached with empty fields.
- Fields spread from the body (`{ ...req.body.user }`) are recognised.
- GraphQL SDL scanning skips test files and commented-out `gql` / `typeDefs` blocks, and emits all CLI warnings in English (including when `export` finds zero operations).
- `detectFrameworks` returns `[]` instead of falling back to all adapters when `package.json` declares an unsupported web framework (such as Hono, Koa or SvelteKit).
- Next.js App Router discovers `route.tsx` / `route.jsx` files, while Pages Router skips Astro `APIRoute` files and scopes `req.method` inference per HTTP method.
- Pre-handler Express middlewares reading `req.body` without schema validation no longer overwrite or suppress the terminal controller's inferred body schema.
- Deeply nested or self-referencing object/array schemas now fall back to valid non-null example values at maximum recursion depth (`depth > MAX_DEPTH`) for non-nullable types.

## 0.2.0 - 2026-09-26

### Added

- **Express, Fastify and NestJS support**, with the framework detected automatically from `package.json` (`--framework auto`).
  - Express: nested `app.use('/prefix', router)` mounts across ESM and CommonJS files, `router.route()` chains, auth and validator middlewares.
  - Fastify: plugin prefixes (imported, inline and `@fastify/autoload`), `route({...})`, JSON Schema bodies and querystrings, auth hooks.
  - NestJS: global prefix, URI versioning, guards and `@Public()`, `@Body`/`@Query`/`@Headers`, class-validator DTOs and Zod pipes.
- **Library API**: `import { scanProject, generateOpenAPI, ... } from 'routier'`, with TypeScript declarations.
- `routier.json` configuration file with an interactive setup wizard.
- OpenAPI 3.0.3 output (`--format openapi`), used as the single source for the Postman and Insomnia exporters.
- Inference of auth headers, custom headers, query parameters and request bodies (Zod 3/4, JSON Schema, DTOs), including schemas imported from other files and the `@/` alias.
- GraphQL: `extend type`, custom root types (`schema { query: RootQuery }`), and sample variables for enums and input objects.
- `routier scan --json`, `--no-interactive`, `--exclude` and validation of every option and `routier.json` value.

### Changed

- The CLI and the README are now in English; a Spanish README is available in `README.es.md`.
- Authorization is documented as an OpenAPI `bearerAuth` security scheme, and GraphQL operations are examples of the real endpoint instead of fake paths.
- Collections define `token` and header variables, and include query and path parameters.
- Node.js 22.12 or newer is required.

### Fixed

- Next.js handlers with a destructured context (`GET(req, { params })`) are now analysed.
- Comments are removed without breaking strings that contain `//` (such as URLs).
- The `Authorization` header is only added to the handlers that actually read it, and `GET` requests never get a body.
- Routes inside monorepo workspaces (`apps/web/app/...`) keep their real path; private folders and intercepted routes are ignored.
- `z.array(z.object({...}))` produces an array example.
- Insomnia header variables are valid template identifiers.
- The GraphQL endpoint path is taken from the project instead of being hard-coded to `/api/graphql`.
- Importing the package no longer runs the CLI.

## 0.1.0 – 0.1.2 - 2026-06-18

- First public releases: Next.js App Router and Pages Router scanning, GraphQL SDL operations, and Postman / Insomnia exporters.

