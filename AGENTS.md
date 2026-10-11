# AGENTS.md

Guía para agentes de código (Claude Code, Codex, Cursor…) que trabajan en este repositorio.
Qué es Routier y cómo se usa está en `README.md`; cómo se contribuye, en `CONTRIBUTING.md`.
Este archivo dice **cómo se trabaja**.

## El proyecto en una línea

Routier es una CLI y biblioteca en TypeScript que lee el código de una API (Next.js, Express,
Fastify, NestJS y schemas GraphQL) y genera colecciones OpenAPI, Postman e Insomnia **sin ejecutar
ese código**. El flujo es siempre:

```
código del usuario → adaptador (src/parsers/<framework>) → ScanResult → OpenAPI → Postman / Insomnia
```

- **OpenAPI es la única fuente de verdad.** Los exportadores leen el documento OpenAPI (con
  `parseOpenAPI`), nunca el `ScanResult` directamente. Si un dato tiene que llegar a Postman o
  Insomnia, primero tiene que estar en OpenAPI.
- Las marcas internas (`x-validated`, `x-date-object`) se quitan en `publicSchema` antes de salir.
- Lo común a todos los adaptadores vive en `src/parsers/shared/`: helpers léxicos (`code.ts`),
  rastreo del body y la query (`flow.ts`), autenticación (`auth.ts`), Zod, Joi y TypeBox
  (`zod.ts`, `schemas.ts`), tipos y DTOs (`classes.ts`) y valores de ejemplo (`examples.ts`).
  Antes de escribir un helper nuevo, buscar si ya existe ahí.

## Comandos

- Node.js 22.12 o superior. El gestor es **pnpm**, con la versión fijada en `package.json`
  (`corepack enable`). Si la versión global de pnpm no coincide, usar
  `npx pnpm@<versión de packageManager>`.
- `pnpm test` (node:test + tsx), `pnpm run typecheck`, `pnpm run build`.
- Probar la CLI desde el código: `pnpm run dev -- scan --cwd tests/fixtures/next-app`.
- La CI corre typecheck, tests, build, una prueba de humo de la CLI y `npm pack --dry-run` en
  Linux (Node 22 y 24) y Windows (Node 22). Lo que se rompe en Windows también cuenta.

## Principios del análisis

- **Nunca se ejecuta código del usuario**: ni `import()`, ni `require`, ni evaluar expresiones.
  Todo es análisis estático del texto.
- **Mejor callar que inventar.** Un endpoint, un campo o una auth inventados son peores que uno
  que falta: el usuario confía en la colección y la manda tal cual. Ante la duda, no se agrega.
- Se reconocen **patrones que aparecen en proyectos reales**, no casos teóricos. Cada patrón
  nuevo se justifica con un ejemplo concreto de dónde aparece.
- Los **valores de ejemplo tienen que pasar la validación del servidor** (largos, mínimos,
  formatos, regex, enums). Una request que falla por un ejemplo inválido es un bug de Routier.
- El rendimiento importa: los proyectos grandes tienen miles de archivos. Leer archivos con el
  `SourceLoader` (que cachea) y cortar la recursión con límites de profundidad y guardas de ciclos
  (`inProgress`), nunca esperando la propia promesa.

## Testing

- Cada cambio de comportamiento viene con su prueba: **primero el fixture más chico posible** en
  `tests/fixtures/` y una prueba que falle, después la implementación.
- **Los fixtures son sintéticos.** Nunca se copia código de proyectos privados ni de clientes,
  aunque sea para reproducir un bug: se reescribe el patrón mínimo con nombres genéricos.
- No instalar otro framework de testing ni herramientas nuevas por iniciativa propia. Lo mismo para
  dependencias de runtime: hoy son cinco y cada una nueva pesa en cada `npx routier`.
- **Laboratorio de proyectos reales**: el mantenedor tiene, fuera del repositorio, copias de
  proyectos reales con su lista de endpoints escrita a mano y una prueba en vivo con Newman y el
  importador de Insomnia. Antes de una versión nueva se corre ahí. Sus resultados, rutas y
  nombres de proyectos **no entran al repositorio**.

## Git y publicación

- Se trabaja en `dev`. `main` está protegida y **los PR `dev` → `main` los aprueba y mergea el
  usuario**. Dependabot abre sus PR contra `dev`.
- Commits con [Conventional Commits](https://www.conventionalcommits.org/) (`feat:`, `fix:`,
  `docs:`…), en inglés.
- **Push, PR y release son acciones hacia afuera**: el agente las hace solo con OK explícito, uno
  por acción. Un OK para abrir un PR no cubre el release.
- Se publica en npm creando un GitHub Release `vX.Y.Z` (el tag coincide con `version` de
  `package.json`); lo hace `release.yml` con Trusted Publishing (OIDC). **No hay tokens de npm** y
  el agente nunca pide uno ni contraseñas.
- **Pocas versiones y con contenido.** Los cambios se agrupan en una versión probada; nada de
  0.3.1, 0.3.2, 0.3.3 en pocos días. Mientras no se publique, la sección del `CHANGELOG.md` queda
  como `Unreleased` y se le pone la fecha al publicar.

## Código y documentación

- TypeScript estricto, ESM (`"type": "module"`, imports relativos con `.js`), sin `any` nuevos
  salvo en el JSON de OpenAPI, Postman e Insomnia.
- **Identificadores en inglés; comentarios en español.** Los comentarios explican **por qué**,
  sobre todo cuando el porqué es una rareza de un framework o de una librería. El qué ya lo dice
  el código.
- **La salida de la CLI y la documentación pública van en inglés**; `README.es.md` es la versión
  en español y se mantiene a la par de `README.md`.
- Fechas absolutas ("2026-10-11"), nunca "ayer" ni "la semana pasada".
- **Dónde va cada cosa:**
  - *Qué hace y cómo se usa*: `README.md` y `README.es.md`.
  - *Qué cambió*: `CHANGELOG.md` ([Keep a Changelog](https://keepachangelog.com/)).
  - *Cómo se contribuye*: `CONTRIBUTING.md`.
  - *Cómo se trabaja*: este archivo.
- Los documentos internos (`developer_guide.md`, `SPECIFICATION.md`, `roadmap_local.md`,
  `docs/`) están en `.gitignore` y pueden estar desactualizados: el código manda.
- Antes de cerrar un cambio que el usuario va a notar: actualizar los dos README (tabla "What
  Routier detects", límites, roadmap) y el `CHANGELOG.md`, y revisar que describan el código de
  verdad.

## Cómo se decide

- Decisiones de producto (qué patrones soportar, formato de salida, versión): presentar **2 a 4
  opciones concretas con datos medidos** (cuántos endpoints detecta, en qué proyectos aparece el
  patrón, qué cambia en la colección), una recomendada, y que elija el usuario.
- No afirmar nada sobre un framework o una librería sin verificarlo contra su código o su
  documentación.
- Excepción: cuando el encargo es "hazlo completo y no preguntes", avanzar hasta el final y
  resumir al terminar las decisiones tomadas por cuenta propia.

## Antes de crear un release

- [ ] `pnpm run typecheck` y `pnpm test` pasan, también en un clon limpio.
- [ ] `npm pack --dry-run`: solo `dist/`, los README, `CHANGELOG.md` y `LICENSE`, y un tamaño
      razonable.
- [ ] El laboratorio de proyectos reales no empeoró respecto a la versión anterior.
- [ ] `version` de `package.json`, la sección del `CHANGELOG.md` (con fecha) y el tag coinciden.
- [ ] Los README describen lo nuevo y sus límites.
- [ ] Ningún archivo nuevo trae código, nombres o rutas de proyectos privados.
- [ ] El PR `dev` → `main` está mergeado y la CI de `main` está en verde.
