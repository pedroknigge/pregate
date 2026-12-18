# PREGATE 100× — análisis completo y plan de optimización

Fecha: 2026-12-17 · Base: `pregate` 0.0.24 / core 0.0.1 · Fuentes: `docs/plans/pregate/sources.md`
Evidencia de exploradores: `.orderfield/deliverables/precision/report.md`, `.orderfield/deliverables/speed/report.md` (mediciones en `.orderfield/deliverables/`; el scratch se limpió al cerrar el field), y lectura directa del árbol.

> "100×" no sale de un solo cambio. Sale de cinco palancas que se multiplican:
> **(1)** sacar el costo fijo por llamada (launcher + arranque + recálculo),
> **(2)** dejar de evaluar lo que no aporta señal (reglas y archivos fuera de alcance),
> **(3)** pasar de instalar global a un proyecto fijado (pin exacto) con binario y hooks en el repo, dejando lo global como bootstrap/opt-in y CI como frontera,
> **(4)** convertir la confianza en un ritmo por regla (observar → avisar → bloquear) y
> **(5)** hacer que el producto se explique solo para alguien sin conocimiento.

---

## 1. Resumen ejecutivo (top 10 palancas)

| # | Palanca | Evidencia | Impacto | Esfuerzo | Métrica objetivo |
|---:|---|---|---|---|---|
| 1 | **Launcher rápido**: quitar del camino caliente el escaneo shell de consentimiento (`assets/launcher.sh`) o moverlo al motor | `measure.log`: hook shell vía launcher 31.8 ms vs motor directo 13.5 ms p50 | −18 ms en **cada** hook | Bajo | shell/no-preset p50 ≤ 25 ms (hoy 31–33 ms) |
| 2 | **Proyecto fijado por defecto (híbrido)**: `devDependency` exacta + binario por plataforma en `optionalDependencies`, hooks del repo al binario local; `init --local` con archivo firmado para proyectos no-Node; global solo bootstrap/opt-in; CI como frontera | `package.json:32-39` solo empaqueta el launcher Node; `bin/pregate.mjs` descarga ~55 MB al primer uso (`docs/guides/installation.md:33`); ruta local existe a medias y cubre 4/6 harness (`docs/guides/installation.md:208-311`, `src/install.ts:259`) | Elimina updates globales, version skew y PATH; arranque más rápido | Medio | 0 escrituras en `~/.claude`, `~/.codex`, `~/.local` por defecto; 1 versión exacta por repo; CI corre la versión del proyecto |
| 3 | **Caché de análisis por contenido + parseo incremental**; admitir caché de "before" incluyendo hashes de dependencias (barrels/tsconfig) | `docs/ARCHITECTURE.md` A12; perfil: parse 6.5 ms + analyze 22.7 ms por lado; lockOf en caliente 1.6 ms | −30–60 % en ediciones de archivos grandes | Medio | 2.000 líneas p95 ≤ 150 ms (hoy 247 ms) |
| 4 | **Precisión gobernada por evidencia**: arreglar top reglas FP, corpus por lenguaje/framework, recall, etiquetas humanas, y no recomendar por defecto packs sin evidencia | `docs/guides/rule-precision.md:7-51`: 5.948 hallazgos, 203 etiquetas (3.4 %), 34/49 packs sin medir; 4 packs <70 % | 10× menos ruido, más confianza para bloquear | Medio-Alto | 0 packs <70 % recomendados como deny; ≥6 etiquetas por pack; recall medido |
| 5 | **Ritmos por regla**: observar → avisar → bloquear con promoción automática por evidencia (y degradación por FP) | `src/gate.ts:29-50` (nudge semanal), `pregate promote --preview`; sin cadencia por regla | Elimina bloqueos innecesarios y acelera adopción | Medio | 0 denies por reglas <70 % precisión; 80 % de promociones en 14 días |
| 6 | **UX de una sola decisión**: un comando (`init`), defaults seguros, lenguaje llano, sin `approve <code>` obligatorio ni terminal separada para el caso feliz | `docs/features/initialization.md:1-40`, `src/guided-terminal.ts:38-67`, `src/cli.ts:48-100` (~70 comandos en usage) | Onboarding de minutos a <60 s | Medio | 1 comando + 1 confirmación; abandono <10 % |
| 7 | **Quitar del camino caliente los chequeos caros**: `check/audit` incremental por defecto, guías y previews perezosos, packs y gramáticas cargados bajo demanda | `measure.log`: audit 171 ms vs incremental 66 ms; guide --preview 227 ms; binario compilado 123 MB | −2–3× en CLI | Bajo-Medio | audit p50 ≤ 80 ms; guide p50 ≤ 120 ms |
| 8 | **Binario/paquete más chico y sin Node**: eliminar `bin/pregate.mjs` (Node + `spawnSync`) y externalizar packs opcionales | `bin/pregate.mjs:1-44`; `package.json:32-39`; 123 MB binario medido en scratch | −15–20 ms de arranque, instalación offline | Medio | arranque ≤ 5 ms; binario ≤ 40 MB |
| 9 | **Cerrar los bloqueos evitables**: `enable`/`disable`/aprobación solo-terminal, Stop cap, `ask`, shell guard y `uncertainty` con parser distinto | `docs/guarantees.md:62-120`, `src/admission.ts:1-130`, `src/uncertainty.ts:1-44`, `src/register.ts:56-145` | Menos interrupciones; agente no queda trabado | Bajo-Medio | 0 bloqueos de configuración en el flujo feliz; 0 parses divergentes |
| 10 | **Medir con un gate real**: el benchmark actual ya falla su propio presupuesto (200 líneas p95 172 ms >150; 2.000 líneas 247 ms; shell 33 ms >25) | `bench.log` (25 runs, esta máquina) | Convierte "100×" en métrica visible | Bajo | Gate CI bloqueante en `hook-latency` + una métrica de precisión y onboarding |

---

## 2. Línea base medida

### 2.1 Velocidad (medida hoy en esta máquina arm64; `bench.log`, `measure.log`)

| Ruta | p50 ms | p95 ms | Presupuesto | Estado |
|---|---:|---:|---|---|
| `engine --version` | 10.2 | 10.6 | — | — |
| hook pre: shell directo al motor | 13.5 | 13.9 | 25 ms (shell p50) | OK |
| hook pre: shell vía launcher | 31.8 | 33.2 | 25 ms | **excede** |
| hook pre: sin preset (Bash) | 27.9 | 30.3 | 25 ms | **excede** |
| hook pre: Write fuera de alcance | 57.0 | 59.1 | 150 ms | OK |
| hook pre: 200 líneas 1er toque | 84.0 | 111.8 | 150 ms | OK (bench.ts: 90/172 → excede) |
| hook pre: 2.000 líneas 1er toque | 126.5 | 128.8 | 150 ms | OK (bench.ts: 155/247 → excede) |
| hook pre: 2.000 líneas con deuda | 159.1 | 170.9 | 150 ms | **excede p95** |
| `check --staged` | 135.4 | 165.5 | CI | — |
| `check --all` (demo) | 138.2 | 177.5 | CI | — |
| `audit` | 170.8 | 177.6 | — | — |
| `audit --incremental` | 66.1 | 67.7 | — | **2.6× más rápido** |
| `doctor` | 116.6 | 118.9 | — | — |
| `status` | 94.6 | 98.6 | — | — |
| `guide --preview` | 227.3 | 243.9 | — | — |
| `hook session-start` | 93.0 | 136.1 | — | — |

Notas (detalle en `.orderfield/deliverables/speed/report.md`):
- `bun run bench` (25 corridas, `bench.log`) da peor p95 que la medición dirigida (varianza alta: 200 líneas p95 172 ms vs 112 ms). **El presupuesto de 150 ms p95 ya se incumple en 7 de 10 rutas** y CI usa `--inform`, así que nadie lo frena. Línea base CI commiteada: p95 127.8–264.4 ms en darwin/linux y 801.6–948.8 ms en win32 (`bench/latency-baseline.json`).
- **Launcher**: aísla +16.8 ms por hook (directo 14.5 ms vs launcher 31.3 ms); de eso, `rm -rf` de limpieza 3.1 ms, timer 0.5 ms, `sh -c true` 3.5 ms y ~9.5 ms de lectura del script/escaneo de consentimiento/`mktemp`/fork+wait (`assets/launcher.sh:382-432,499-565`). El prototipo documentado decía +0.8–1.3 ms (`docs/ARCHITECTURE.md:45-49`): la diferencia es deuda de rendimiento real.
- **Git**: cada spawn de `/usr/bin/git` cuesta 15–17 ms en esta máquina. Conteos: `check --staged`/base 7 (~105 ms solo git), `doctor` 6, `status` 5, `session-start` 3, `audit` 2, `check --stdin` 1, primer toque de edición 1, Write fuera de alcance 1 (`src/workspace.ts:262-284,343-357`, `src/state.ts:460-462`, `src/recorded.ts:398-400`).
- **Caché de lock**: warm hit 1.74 ms en proceso, pero el archivo de lock mide 238.772 bytes y la caché ~255 KB; cada hook re-lee y re-hashea lock/preset/build y todos los packs (path packs se re-leen y re-hashean completos; git packs leen pin+árbol+sha; `src/lock-cache.ts:31-48,95-137`). Miss en frío: +9.1 ms (`compileHere` + `storeCompiledLock`).
- **WASM/patrones**: `grammars()` primera llamada 16.6 ms (dev); parse 200 líneas 2.1 ms en caliente / 11.7 ms primera; parse 2.000 ~7.8 ms por estado; analyze 2.000 warm ~46.6 ms dev (docs ~24 ms). `evaluate.ts:39,264-268` y `match.ts` guardan patrones compilados en un `WeakMap` **por proceso**: cada hook nuevo recompila todos los patrones.
- **CLI**: `check --staged/base` recompila el lock desde cero (`contract-diagnostic.ts:347-359`) y además compila el preset base otra vez (`recorded.ts:236-238`); `audit` compila `contractState` 2 veces y hace 2 `ls-files -s`; `audit --incremental` todavía re-lee y hashea **todos** los inputs cada vez (`audit-cache.ts:62-74`); `status`/`doctor` compilan contrato y hacen 5–6 spawns git; `cli.ts:1-41` importa estáticamente ~35 módulos, así que `--version`/`--help` cuestan ~10 ms.
- Perfil interno (caliente): `onPreEdit` 300 líneas: imports 41 ms (solo en el arranque del proceso), `lockOf` 1.6 ms, `parse after` 6.5 ms, `analyze after` 22.7 ms, `parse before` 6.8 ms, `analyze before(compared)` 1.7 ms, `introduced` 1.6 ms, `state.record` 0.7 ms. El costo dominante es **parseo + análisis por edición**, y fuera de eso el **arranque del proceso + launcher**.
- Tamaño real del binario compilado de prueba: **123.273.698 bytes (~117.6 MiB)** vs "about 66 MB" en `docs/ARCHITECTURE.md:726`; el npm descarga ~55 MB (comprimido).

### 2.2 Precisión (explorador `precision`)

- 5.948 hallazgos, 49 packs, 8 repos, 238 archivos; **203 etiquetas (3.4 %)**; 140 TP / 49 FP / 14 inciertos; 9 packs validados, 4 bajo el umbral (`pstack` 5/17, `typescript` 7/16, `express` 5/14, `vibe-proof` 6/15), 2 con muestra chica, **34 sin medir** (incluye `core`).
- Peores reglas por FP: `express/EX-STATUS-001` 0/9, `vibe-proof/VP-CONSOLE-001` 1/9, `typescript/TS-THROW-001` 0/6, `pstack/PS-COMMENT-001` 5/17, `senior/SR-CHAIN-001` 2/3, `typescript/TS-CONST-001` 0/1, `node/NODE-ENVPARSE-001` 0/1.
- **No se mide recall** (`src/feedback.ts:63`); el oráculo diferencial es solo TS/TSX (`test/match.test.ts:481-544`); sin Python/Go/Rust; corpus sin React/Next/Vue/Svelte y `toml` etiquetado `rust` cuando es Go (`bench/corpus.json:52-53`).
- 645 de 1.200 checks son obligaciones `fitness` sin verificador vinculado (no chequean nada hasta que un humano vincule un comando; `packs/COVERAGE.md:30-35`).
- `guide`/`scan` recomiendan packs no validados aunque muestren la etiqueta (`src/scan-command.ts:87-105`, `src/onboard.ts:378-399`).
- Feedback humano local (correcto/FP/incierto) no vuelve a evidencia ni severidad (`src/feedback.ts:42-64`, `src/report.ts:81-86`).

### 2.3 UX, distribución y bloqueos (lectura directa; el explorador UX no completó por timeouts del harness)

- Flujo de primer uso: instalar global → `setup` (escribe ajustes globales de cada harness) → `enable` (solo humano en terminal; el hook niega que lo corra un agente) → revisar → `pregate approve <code>` en terminal → `status` → `audit` (`docs/features/initialization.md:1-40`, `docs/features/guided-project-workflow.md:1-70`). Muchos conceptos nuevos: preset, lock, consent, advisor/shadow/enforce, packs, methodologies, layers, ratchet, fitness, baseline, digest, approval code.
- Superficie CLI enorme: ~70 líneas de comandos en `src/cli.ts:48-100`; el README promete "siete comandos de uso diario" (`README.md:1-40`).
- `pregate enable`/`disable` son solo-humanos y en terminal separada; aprobación por código/digest; sólo Claude Code padre y agy tienen `ask` nativo; el resto depende de copiar/pegar en terminal (`docs/features/approval-in-harness.md:1-90`, `src/cli.ts:201-213`).
- **Trampa de modo**: `guide --preview` por defecto es `advisor` (`src/guided.ts:218`), pero `onboardingPreset` pone `shadow` (`src/onboard.ts:403`) y `compile.ts:319-322` fuerza `enforce` en toda regla `core/*` salvo en `advisor`: elegir "shadow/observar" igual bloquea con las reglas core (p. ej. `EVA-GEN-*`). El nombre del modo promete algo que no cumple.
- Instalación global: `install.sh`/`install.ps1` bajan ~55 MB por versión a `~/.local/share/pregate/<version>/`; `bin/pregate.mjs` (Node, `#!/usr/bin/env node`, `spawnSync`) descarga al primer uso (`docs/guides/installation.md:33`, `bin/pregate.mjs:1-44`); `setup` escribe hooks en `~/.claude/settings.json`, `~/.codex/hooks.json`, `~/.cursor`, `~/.gemini` y el launcher en `~/.local/bin/pregate` (`src/machine.ts:62-71,274-289`, `src/register.ts:1-25`); `pregate update` actualiza el motor global y prepara revisiones por proyecto registrado (`docs/features/project-update.md:1-60`).
- Ya existe una ruta "project-local" (`pregate prepare` + `pregate project launcher` + `pregate project hooks`) pero depende del caché global `<DATA>/<version>` y cubre solo 4 harness (Claude, Codex, Cursor, agy) (`docs/guides/installation.md:208-311`).
- **Reproducibilidad**: `lockOf` recompila el preset en memoria con el motor actual moviendo pins (`rebased`, `src/contract-diagnostic.ts:189-226`), así que "cualquier motor juzga cualquier proyecto": evita bloqueos por versión pero un repo pinneado a 0.0.24 puede correr con 0.0.25 sin avisar y el lock en disco ya no es la verdad exacta.

---

## 3. Velocidad: cómo llegar a 100×

### Dónde se va el tiempo hoy

1. **Launcher shell (≈18 ms por hook)**: `assets/launcher.sh` (567 líneas) hace `has_consent`, `ce_scan` y `checkout_enforced` (glob/grep/awk sobre `consent/*.json` y `proposals/*.json`, git en casos no simples) antes de lanzar el motor, más watchdog en subshell. Medido: 31.8 ms vs 13.5 ms directo.
2. **Arranque del motor (≈10 ms)**: binario Bun compilado + carga de gramáticas WASM y packs embebidos (123 MB de binario; `bin/pregate.mjs` suma Node + `spawnSync` si se usa la ruta npm).
3. **Por edición (≈39 ms en 300 líneas, más en 2.000)**: parsear after y before, analizar ambos, evaluar reglas aplicables y `state.record`.
4. **CLI pesada**: `guide --preview` 227 ms, `audit` 171 ms (incremental 66 ms), `doctor` 117 ms, `status` 95 ms.

### Palancas (ordenadas por retorno)

| ID | Cambio | Archivos clave | Cómo se logra | Métrica |
|---|---|---|---|---|
| S1 | **Launcher casi cero** | `assets/launcher.sh`, `src/machine.ts`, `src/register.ts` | (a) Hot path sin glob/grep: un solo JSON índice de consentimiento o un binario nativo mínimo; (b) delegar consentimiento al motor (que ya lo verifica) y dejar al launcher solo como watchdog; (c) hooks apuntan directo al binario en modo proyecto fijado | −18 ms en cada hook; shell p50 ≤ 25 ms |
| S2 | **Sin Node en el camino** | `bin/pregate.mjs`, `package.json` | Publicar binarios por plataforma como paquetes opcionales (patrón esbuild); el CLI local resuelve el binario sin descargar ni arrancar Node | arranque ≤ 5 ms; 0 descargas en runtime |
| S3 | **Caché de análisis válido** | `src/recorded.ts`, `src/ts.ts`, `docs/ARCHITECTURE.md` A12 | El "before" se re-analiza cada vez por miedo a barrels/tsconfig. Cachear por `sha(rel, sha(text), lockHash, sha(dependency inputs))` e invalidar por hash de las entradas que `analyze` lee (barrel/tsconfig), no por tiempo; precompilar patrones en el lock (hoy `evaluate.ts:39,264-268` los recompila por proceso) | 2.000 líneas p95 ≤ 150 ms; −50 % en 2º toque |
| S4 | **Parseo incremental** | `src/recorded.ts:112-137`, `src/ts.ts` | Reutilizar el árbol tree-sitter del "after" anterior y aplicar el edit (tree-sitter `edit` incremental), o cachear el AST por hash de contenido; saltar `parse before`/`analyze before` cuando `comparedLock` está vacío y `grammars()` cuando ninguna regla aplica (`recorded.ts:192,397,509` hoy son incondicionales) | parse after ≤ 1 ms; 0 `grammars()` en paths fuera de alcance |
| S5 | **Filtrar alcance antes de admitir/dependencias** | `src/recorded.ts:381-412,467-504`, `src/dependencies.ts:25-101` | `preDependencies` corre para cada root aunque el archivo esté fuera de alcance y llama `lockOf`+snapshot+`grammars()`+`git cat-file`; `preEdit` hace `load(root)`/snapshot antes de `inScope`. Precheck barato de scope desde preset/lock antes de todo (Write fuera de alcance: 65.2 ms → ~33 ms) | Write fuera de alcance p50 ≤ shell+3 ms; 0 git spawn/WASM fuera de alcance |
| S6 | **Menos spawns de git** | `src/workspace.ts:262-284,343-357`, `src/state.ts:300-317,460-462`, `src/status.ts:97-106`, `src/exclude-scan.ts:149` | Cada spawn cuesta 15–17 ms: leer objetos sueltos/packs en proceso o un solo `git cat-file --batch`; eliminar git en doctor/status cuando baste fs; staged/base 7 spawns → ≤1; primer toque 1 spawn con lectura combinada | ≤1 spawn git por hook caliente; 0 en status/doctor; `check --staged` p50 ≤50 ms |
| S7 | **Admisión de lock O(1)** | `src/lock-cache.ts:31-48,95-137,155-185` | Evitar leer/hashear 238 KB de lock + 255 KB de caché y re-hashear todos los packs (path/git) en cada hook; usar `stat`/inodo + versión de fuente y validar bytes completos solo al cambiar (manteniendo el deny por lock stale de A9) | admisión p50 ≤0.5 ms; costo independiente del tamaño del pack |
| S8 | **Reusar compilación en check/audit/status/doctor** | `contract-diagnostic.ts:347-359`, `recorded.ts:236-238`, `status.ts:77-87`, `audit-command.ts:96,105` | `recompiled` y `contractState` recompilan desde cero (algunos 2 veces); usar la caché de lock ya claveada por preset/lock/fuentes/build y compilar una vez | 1 compilación o 0 por comando; −10–20 ms en check/audit/status/doctor |
| S9 | **Audit incremental de verdad** | `audit-cache.ts:27-37,62-74`, `audit-command.ts:135-160` | El incremental aún lee/hashea todos los archivos y valida el JSON completo (hasta 4 MiB); usar checkpoints firmados por archivo (patrón `dependency-cache.ts`) y escalar por archivos cambiados | incremental p50 ≤25 ms en repo chico; tiempo proporcional a cambios |
| S10 | **Carga perezosa de CLI y guías** | `src/main.ts:34-36`, `src/cli.ts:1-41`, `src/guided.ts`, `src/scan-command.ts` | `cli.ts` importa estáticamente ~35 módulos (machine 1333 líneas, guided 609…); commands bajo demanda; `guide --preview` 227 ms y `audit` compila 2× | `--version` p50 ≤5 ms; guide ≤100 ms |
| S11 | **Proceso residente opcional** | nuevo worker local por proyecto/sesión | Para hooks repetidos: socket Unix con worker que mantiene motor + WASM + caches calientes; CLI sigue funcionando sin daemon. Resuelve el techo del arranque (10 ms) + `grammars()` (16.6 ms) + JIT/compilación de patrones | hook p50 ≤5–15 ms en sesión activa |
| S12 | **Benchmark que muerda** | `scripts/bench.ts`, `scripts/latency-gate.ts`, `.github/workflows/ci.yml` | Quitar `--inform` en las rutas violadas; presupuesto por ruta (shell/no-preset/200/2.000); publicar p50/p95 reproducible y comparar con `bench/latency-baseline.json` | CI rojo si p95 > presupuesto |

**Meta 100× realista en velocidad**: el hook típico (200 líneas, segundo toque) hoy p50 71 ms. Con S1 (−18) + S2/S5/S6 (−20 a −40) + S3/S4 (−15 a −25) queda en **5–15 ms**, es decir **5–15×** en el hook; en sesión activa con daemon puede ser **20–50×**. El "100×" bruto aparece al sumar **llamadas evitadas** (dejar de analizar de más, no bloquear en falso, no re-chequear en CI lo que ya pasó en local) y al eliminar descargas/arranques de Node por invocación.

---

## 4. Precisión: cómo llegar a 100×

| ID | Palanca | Evidencia | Impacto | Esfuerzo | Métrica |
|---|---|---|---|---|---|
| P1 | Reescribir/estrechar las reglas top FP con más contexto (use-def, argumentos, receiver, excepciones) | `rule-precision.md:44-51` | Alto | Medio | 4 packs bajo umbral → ≥70 %; FP 49 → ≤15 |
| P2 | Corpus amplio por lenguaje y framework + arreglar `toml` (Go→rust) | `rule-precision.md:35,207`; `bench/corpus.json:52-53` | Alto | Alto | 49/49 packs medidos; ≥1 repo por framework |
| P3 | Reporte por **regla** + etiquetas humanas independientes + **recall** con mutaciones sembradas | `rule-precision.md:24-28,113,470-477`; `feedback.ts:63` | Alto | Medio | precisión y recall por regla 100 % de las que reportan |
| P4 | Gatear recomendaciones por estado de evidencia y confianza por regla | `src/pack-evidence.ts:59-67`, `src/scan-command.ts:87-105`, `src/onboard.ts:378-399` | Alto | Medio | 0 packs no validados propuestos como deny; 0 auto-seleccionados |
| P5 | Un solo parser de `uncertainty` (TS vs regex en wrappers) + telemetría de fallos | `src/uncertainty.ts:4-13`, `src/register.ts:56-145`, `src/decide.ts:20-27` | Medio | Bajo | 0 desacuerdos wrapper/motor; 100 % de fallos clasificados |
| P6 | Devolver feedback local a evidencia/severidad y defaults | `src/feedback.ts:42-64`, `src/report.ts:81-86` | Medio | Medio | precisión revisada por regla ≥6 etiquetas; feedback cambia severidad |
| P7 | Hacer accionables las 645 obligaciones `fitness` (sugerir verificador, mostrar % vinculado) | `packs/COVERAGE.md:30-35`, `src/contract.ts:246-259`, `src/project-discovery.ts:75-95` | Alto | Medio | % obligaciones vinculadas visible y creciente desde ~0 |
| P8 | Estabilizar identidad del ratchet ante rename+edit | `src/ratchet.ts:55-78,88-131`, `src/ts.ts:245-270` | Medio | Medio | 0 FP de baseline perdido en fixtures rename+edit |
| P9 | Extender oráculo diferencial a Python/Go/Rust y gramática parcheada | `test/match.test.ts:481-544`, `docs/ARCHITECTURE.md:693,722` | Medio | Medio | 0 diferencias en 4 gramáticas; ≥15k comparaciones por familia |

**Idea central de precisión**: hoy el producto pasa de "patrón que encuentra forma" a "regla que afirma un hecho". Las reglas que no pueden probar el hecho (p. ej. `res.status(500)` seguido de `res.send()` en otra línea, `throw` del runtime, `console.log` de arranque) deben dejar de ser `deny` hasta tener facts semánticos o una muestra medida. Eso multiplica la confianza percibida (menos ruido) y permite endurecer sin miedo.

---

## 5. UX/UI para usuarios sin conocimiento

Principio: **una decisión, lenguaje llano, reversible, sin terminal separada para el caso feliz**.

| ID | Cambio | Dónde | Detalle |
|---|---|---|---|
| U1 | **Un solo comando de inicio** | `src/init.ts`, `src/guided.ts`, `src/onboard.ts`, `src/install.ts` | Reemplazar la cadena install/setup/enable/preview/approve por `init` (en la librería: `npx pregate init`) que detecta stack, propone defaults seguros en advisor, muestra 3 líneas de qué hará y aplica con un "sí". `setup`, `guide`, `pack`, `preset` quedan como avanzados. |
| U2 | **Vocabulario llano y localizado** | `src/message.ts`, `src/status.ts`, `src/guided.ts`, `site/` | Cambiar jerga por resultados: "reglas que bloquean / reglas que solo avisan / sin verificar"; explicar "¿qué acaba de pasar?" en cada hallazgo; detector de idioma del entorno (hoy solo inglés por D23; permitir packs de idioma o al menos mensajes cortos bilingües). |
| U3 | **Defaults y confirmación simple** | `src/guided-terminal.ts:38-67` | "Packs [all] (names or numbers separated by commas...)" → Enter acepta lo recomendado; no preguntar "packs/methodologies/layers" salvo "Personalizar". Mostrar antes de aceptar: X reglas bloquean, Y avisan, Z archivos cubiertos. |
| U4 | **Aprobación sin fricción muerta** | `src/approval.ts`, `src/approval-command.ts`, `src/pending-review.ts`, `src/harness/*` | Aprobar con un clic/Enter dentro del harness en los 6 adapters (hoy solo Claude padre y agy tienen `ask` nativo); eliminar la necesidad de copiar `pregate approve <code>` en terminal para el flujo inicial; `enable/disable` con confirmación nativa en vez de denegar siempre al agente. |
| U5 | **Mostrar valor en la primera sesión** | `src/gate.ts`, `src/status.ts`, `src/report.ts` | Primera línea tras cada edición: "Pregate revisó tu cambio: 0 bloqueos, 2 avisos (clic/`pregate explain`)". Empty state con próximo paso único; "deshacer" visible (`pregate disable`, revertir baseline). |
| U6 | **Recortar la superficie visible** | `src/cli.ts:48-100` | `--help` con 7 comandos; el resto en `--help --all` / docs; unificar verbos duplicados (`init` vs `enable` vs `guide`; `pack add/apply/update`; `preset apply` vs `approve`). |
| U7 | **Errores accionables y telemetría de abandono** | `src/fix.ts`, `src/message.ts`, `docs/guides/` | Un solo siguiente paso por error, con comando copiable; medir tiempo hasta primer contrato activo y hasta primer hallazgo resuelto (sin datos personales). |
| U8 | **Documentación por tarea** | `README.md`, `site/`, `docs/guides/installation.md` | Portada con "60 segundos", 3 caminos (proyecto nuevo, repo existente, equipo/CI), y un glosario de 1 línea por término; hoy el README arranca con 4 secciones y ~70 comandos. |

---

## 6. De instalación global a proyecto fijado (default) + global como bootstrap/opt-in

**Veredicto**: sí tiene sentido como **default**, pero no como reemplazo absoluto del global. Lo que conviene cambiar no es "global → librería npm" en abstracto, sino separar **tres ejes hoy acoplados**:

| Eje | Hoy | Debería ser |
|---|---|---|
| Dónde vive el binario y qué versión corre | global `~/.local/share/pregate/<v>`; el lock se recompila con el motor actual (`rebased`, `src/contract-diagnostic.ts:189-226`) | **fijado por proyecto**: versión exacta en `package.json`/lock o archivo local verificado |
| Dónde se registran los hooks | homes globales (`~/.claude/settings.json`, `~/.codex/hooks.json`, …; `src/machine.ts:62-71`) | **en el repo** (`.claude/settings.json`, `.codex/hooks.json`, `.cursor/hooks.json`, `.agents/hooks.json`) apuntando al wrapper local |
| Dónde vive el contrato | `.pregate/preset.json` + lock (ya local) | igual; el contrato nunca fue el problema |

**Problema actual**: el motor vive en `~/.local/share/pregate/<version>/`, el launcher en `~/.local/bin/pregate`, los hooks en los homes de cada harness, y `pregate update` migra todos los proyectos registrados. Cada versión descarga ~55 MB; el npm solo trae un launcher Node (`bin/pregate.mjs`, `#!/usr/bin/env node` + `spawnSync`) que descarga al vuelo (`docs/guides/installation.md:33`). Resultado: actualizaciones acopladas entre proyectos/agentes, version skew, escrituras fuera del repo y desplazamiento de hooks. La ruta project-local existente (`pregate prepare` + `pregate project launcher` + `pregate project hooks`) depende del caché global `<DATA>/<version>` y cubre solo 4 de 6 harness (Claude, Codex, Cursor, agy; `docs/guides/installation.md:208-311`, `src/install.ts:259`).

### Por qué sí

- **Updates sin acoplamiento**: la versión queda fijada en el repo (como ESLint, Prettier o TypeScript). Actualizar = bump de dependencia en un PR revisado (`pregate update --project --preview` + regenerar presets/locks), no un cambio de máquina que afecta a 10 proyectos.
- **Reproducibilidad exacta**: local, CI y compañeros corren la misma versión; el `rebased` silencioso se vuelve excepción avisada o rechazo accionable ("instalá/prepará la versión pineada").
- **Cero efectos globales**: un repo nuevo queda autocontenido; desinstalar es quitar una dependencia. Se elimina el doble registro global+proyecto (hoy `doctor --verbose` ya detecta `both`).
- **Más rápido**: desaparecen el launcher shell global con su escaneo de consentimiento (medido: +16,8 ms por hook) y el launcher Node de npm; el wrapper del repo llama directo al binario local.
- **Equipo/cloud/CI**: agentes en la nube y runners no dependen de que la máquina tenga `pregate` instalado; el repo lleva hooks y versión.
- **Ya hay base**: existen `project launcher` y `project hooks`; el cambio es extenderlos, no reescribir.

### Dónde no alcanza o tiene costos

- **Proyectos no-Node (Python, Go, Rust)**: una librería npm obliga a npm/bun. Para esos casos hace falta `init --local` que baje el archivo firmado a un directorio ignorado del repo (`.pregate/bin` o caché por hash del lock), con checksum, y que CI ejecute el mismo paso. El paquete npm es el vehículo para JS/TS, no la única vía.
- **Cobertura de harness**: los hooks project-local hoy son 4/6; faltan **OpenCode y Grok**. Hay que extender el registro por proyecto o dejar esos dos como excepción global explícita y documentada.
- **Tamaño**: el binario compilado mide ~118 MiB (~55 MB comprimido). Publicar binarios por plataforma como `optionalDependencies` (patrón esbuild) permite instalación offline y deduplicación del gestor de paquetes, pero cada `node_modules` de proyecto puede pesar; en monorepo/pnpm se amortigua.
- **Seguridad**: el agente puede editar `package.json`/`node_modules` (no están protegidos como `.pregate/`). No es una frontera de seguridad igual que hoy, pero exige: proteger hooks, `package.json` y `.pregate/` con CODEOWNERS/required reviews en CI; fallar cerrado o con error claro si falta el binario pineado (la opción `uncertainty: "closed"` ya existe); y mantener `check --ratchet --base` en CI con la versión de la base como verdad final.
- **Bootstrap del usuario sin conocimiento**: sin binario global, el primer comando debe ser `npx pregate@<v> init` (o instalador standalone). Eso solo funciona si antes existe el flujo de un solo comando (U1); si no, empeora el onboarding.

### Modelo híbrido recomendado

| Capa | Qué hace | Cuándo |
|---|---|---|
| **Proyecto (default)** | Versión exacta en `devDependencies` (o `init --local` con archivo verificado en no-Node), wrapper local `.pregate/bin`, hooks commiteados en el repo, CI usa la misma versión | Todo repo serio, equipos, CI, agentes cloud |
| **Global (bootstrap/opt-in)** | `npx pregate init` o instalador global para arrancar; comodidad personal; fallback en repos sin pin | Primer uso, pruebas, quien quiera "instalar una vez y usar en todo" |
| **CI (frontera)** | `check --ratchet` con la versión fijada por la base; rechaza aflojar contrato | Siempre; es la única garantía real |

Regla práctica: **si el repo tiene `package.json` o lockfile, manda el proyecto; si no, el proyecto igual fija su binario local con checksum; el global nunca registra hooks por defecto ni es requisito para que un repo funcione.**

### Diseño propuesto (compatible con lo que ya existe)

1. **Vehículo de distribución**: `pregate` (JS fino) + `@pregate/darwin-arm64`, `@pregate/linux-x64`, … como `optionalDependencies` (patrón esbuild), sin descarga en runtime; `package.json` fija versión exacta (`"pregate": "0.0.24"`) y el lockfile la reproduce. Para no-Node, `pregate init --local` + `prepare --local` bajan el archivo firmado a `.pregate/bin` (gitignored) o caché por lock, verifican SHA-256/firma y registran el pin.
2. **Hooks del repositorio, sin home**: generalizar `pregate project hooks --harness` a los 6 harness y sacar la dependencia de `<DATA>/<version>`; el wrapper `.pregate/bin/pregate` resuelve `node_modules/.bin/pregate` o el binario local y conserva el watchdog fail-closed (A5/A6). OpenCode y Grok: extender registro por proyecto; si el harness no lo permite, excepción global explícita.
3. **Versión exacta = contrato reproducible**: el lock fija versión; el `rebased` (`compileHere`) deja de ser norma silenciosa: avisar o rechazar con acción (`prepare`/`install`). Actualizar = bump de dependencia en un PR + `pregate update --project --preview`; CI/Action instala la versión del proyecto/base, no la global.
4. **Cero efectos globales por defecto**: `setup` global queda como modo experto/compartido y sin doble registro; `doctor` local-first deja de fallar por launcher global ausente; `migrate --local` detecta instalación global y desregistra los hooks globales de ese proyecto.
5. **Ritmos y runners**: añadir API importable (`analyze`, `compile`, `ratchet`) para integraciones (CI, editores, LSP, MCP) además del CLI; un worker/sesión residente opcional evita pagar arranque por hook.
6. **Seguridad y límites honestos**: hooks + lock + `package.json` protegidos por CODEOWNERS; CI como frontera; documentar que los hooks son cooperativos, no un sandbox.

**Orden de implementación sugerido**:
1. Extender `project launcher/hooks` para resolver binario local sin `<DATA>/<version>` y cubrir OpenCode/Grok.
2. Publicar binarios por plataforma como paquetes opcionales; `init --local` escribe dependencia + hooks + wrapper, con `prepare --local` standalone (archivo firmado) para proyectos no-Node.
3. Exigir versión exacta en el lock (sin `rebased` silencioso; error accionable + opción `uncertainty: "closed"`).
4. Plantillas de CI/Action instalando la versión del proyecto/base.
5. Dejar `setup` global como modo experto explícito, sin doble registro; `migrate --local`.

**Impacto**: elimina la clase entera de bugs de "actualicé y se rompió otro proyecto", permite CI/offline reproducible, quita ~17 ms de launcher global, evita dobles registros y saca al usuario novel de la terminal separada.

---

## 7. Ritmos y bloqueos innecesarios

| ID | Cambio | Evidencia | Detalle |
|---|---|---|---|
| R1 | **Ritmo por regla y por proyecto**: `observe → advise → block` | `src/enforcement.ts`, `src/gate.ts:29-50`, `src/loosening.ts` | Cada regla nace `shadow`/`advisor`; sube a `enforce` cuando acumula N ediciones limpias / días / CI verde (ya hay nudge semanal, convertirlo en cadencia explícita y configurable: `rhythm: "fast" | "daily" | "weekly"`). Baja automáticamente al recibir feedback FP. |
| R2 | **Chequeos por costo**: rápido en Pre, barato y async en Stop/CI | `src/gate.ts`, `src/recorded.ts`, `src/eval` | Pre-edit solo reglas `deny` aplicables al rango editado (ya lo hace); arquitectura/dependencias/fitness pesados a Stop/CI o modo `--deferred`; nunca dos veces el mismo chequeo (local ya pasó → CI no re-evalúa lo idéntico). |
| R3 | **Quitar bloqueos de configuración en el flujo feliz** | `docs/guarantees.md` (What is denied), `src/admission.ts`, `src/pending-review.ts` | `enable`/`disable` y `approve` no deberían obligar a otra terminal: usar confirmación nativa del harness (como `ask` de Claude/agy) en los 6; permitir `pregate init`/`enable` invocado explícitamente por el humano en `!`/chat con consentimiento visible; el agente no puede auto-aprobar, pero el humano sí con Enter. |
| R4 | **Stop y caps menos dramáticos** | `src/message.ts` (`turn-cap`, `file-rule-cap`, `no-progress`, `form-run`), `src/admission.ts` | Convertir cortes duros en resumen + próxima acción; no impedir terminar el turno por un `ask` sin respuesta (hoy `ask-unavailable` bloquea); hacer opt-in los caps agresivos y mostrar cuánto falta. |
| R5 | **Ruido controlado** | `src/decide.ts`, `src/message.ts` (`PREGATE NOTE`), `src/uncertainty.ts` | Notas solo una vez por sesión/archivo (ya); agrupar notas repetidas; `uncertainty: "closed"` como opción por proyecto pero con default abierto y mensaje claro; cerrar el hueco regex vs JSON (`register.ts:56-145`). |
| R6 | **Feedback de 1 clic** | `src/feedback.ts`, `src/report.ts`, `src/project-fitness` | En cada hallazgo: "Esto es correcto / Es falso positivo / No estoy seguro" sin salir del harness; aplicar en el momento (quarantine de regla tras 3 FP, sugerencia de ajuste) y alimentar evidencia. |
| R7 | **Modos por confianza del equipo** | `src/init-presets.ts`, `src/guided.ts`, `src/compile.ts:319-322` | 3 perfiles simples: "Solo avisar" (nada bloquea), "Recomendado" (reglas validadas bloquean, resto avisa), "Estricto" (todo lo validado bloquea, CI falla). Hoy hay que entender shadow/advisor/enforce + overrides + fitness bindings, y además **`shadow` no es silencioso**: `compile.ts:319-322` fuerza `enforce` en todas las reglas `core/*` salvo en `advisor`, así que `guide --enforcement shadow` / `init` legacy igual bloquean con reglas core (p. ej. `EVA-GEN-*`). Renombrar o alinear `shadow` con su promesa. |
| R8 | **Migración sin muro** | `src/ratchet.ts`, `src/audit-command.ts` | En repo existente, baseline automático (ratchet no-new ya existe) y "arreglar los primeros 5" guiado; no pedir 645 obligaciones fitness ni capas antes de tiempo. |

---

## 8. Roadmap en 3 olas

### Ola 0 — Quick wins (1–3 días, riesgo bajo)
- Gate de latencia bloqueante en CI y publicar p50/p95 por ruta (S12).
- Launcher: atajo sin glob/grep en el caso simple; medir de nuevo (S1 parcial).
- Quitar `--inform` en `hook-latency` o ajustar presupuesto/optimizar hasta cumplir.
- P5: unificar parser de `uncertainty` en wrappers (`register.ts`/`windows-command.ts`/`project-claude.ts`).
- P4: no recomendar como deny packs sin evidencia / bajo umbral en `guide` y `scan` (solo preview/explícito); test que lo fije.
- U6: `--help` con 7 comandos (mover el resto a `--help --all`) y glosario en README.
- U5: línea de resumen tras edición + estados vacíos con un solo próximo paso.

### Ola 1 — Producto 10× (2–4 semanas)
- S3/S4/S5: caché de análisis con inputs de dependencias + parseo incremental + carga perezosa; perfil antes/después en `scripts/bench.ts`.
- S9/S10: `audit --incremental` por defecto y guía perezosa.
- Proyecto fijado por defecto: paquetes opcionales por plataforma, `pregate init --local` (JS y no-Node con archivo firmado), hooks de repo para los 6 harness (extender OpenCode/Grok), quitar dependencia de `<DATA>/<version>`, versión exacta en lock sin `rebased` silencioso, `doctor` local-first, plantillas CI con versión del proyecto/base (sección 6, orden 1–4).
- U1–U4: flujo de un comando, lenguaje llano, confirmación nativa en todos los harness.
- P1/P3: arreglar las 5 reglas top FP + reporte por regla con recall por mutaciones; etiquetas humanas en el corpus.
- R1/R7: perfiles de 3 modos y cadencia por regla (empezar por proyecto; luego por regla).

### Ola 2 — 100× y escala (4–8 semanas)
- Daemon/sesión residente opcional (S11) + binario más chico sin Node (S2) y worker local.
- `setup` global como modo experto explícito + `migrate --local` (sin doble registro); CODEOWNERS/CI como frontera y `uncertainty: "closed"` al faltar el pin.
- P2/P7/P8/P9: corpus multi-lenguaje/framework, obligaciones fitness accionables, ratchet estable, oráculo extendido.
- R3/R4/R6: eliminar bloqueos de configuración en el flujo feliz, Stop suave, feedback de 1 clic con cuarentena de reglas.
- API importable + integraciones (LSP/editor/CI/MCP) y distribución de packs versionados por proyecto (roadmap ya propuesto en `docs/ROADMAP.md`).

---

## 9. Cómo sabremos que funcionó (tablero)

| Dimensión | Hoy | Objetivo Ola 1 | Objetivo Ola 2 |
|---|---|---|---|
| Hook pre p50 (200 líneas, 2º toque) | 71 ms | ≤ 35 ms | ≤ 15 ms |
| Hook pre p95 (2.000 líneas) | 247 ms | ≤ 150 ms | ≤ 80 ms |
| Hook shell p50 | 33 ms | ≤ 25 ms | ≤ 12 ms |
| `audit` / `--incremental` | 171 / 66 ms | ≤ 100 / 40 ms | ≤ 50 / 20 ms |
| Packs con evidencia ≥6 etiquetas | 15/49 | 30/49 | 49/49 |
| Packs <70 % recomendados como deny | 4 | 0 | 0 |
| Recall medido | no | sí (por regla) | sí (4 lenguajes) |
| Pasos de onboarding hasta protección activa | 5–6 comandos + terminal | 1 comando + 1 confirmación | 1 comando, 0 terminal extra |
| Escrituras globales para usar en un repo | sí (setup) | no (proyecto fijado default) | no; global solo opt-in |
| Hooks project-local soportados | 4/6 harness | 6/6 (o fallback global explícito para el resto) | 6/6 |
| Versión exacta en lock (sin `rebased` silencioso) | no | sí (error accionable si falta) | sí |
| Proyectos no-Node con pin local verificado | no | sí (`init --local` + archivo firmado) | sí |
| Denials por minuto de sesión (trial) | 17 en 48 sesiones, 8 FP | ≤ 3 FP | 0 FP; <1 % denies |

---

## 10. Riesgos y decisiones abiertas

1. **Fail-open vs seguridad**: si se mueve consentimiento al motor o se elimina el launcher shell, mantener el watchdog nativo (hoy el launcher es el único fail-closed ante crash/timeout; A5/A6). Un lanuchador nativo mínimo conserva la garantía.
2. **Compatibilidad de lock**: fijar versión por proyecto exige decidir si se mantiene `rebased` como fallback (recomendado: warning visible, no silencioso) y cómo migran los proyectos con lock 0.0.x.
3. **Evidencia**: bajar reglas FP de `deny` puede reducir "detección" percibida; compensar con recall medido y más reglas validadas, no ocultando el estado.
4. **Idioma**: D23 fija inglés; para usuarios sin conocimiento conviene al menos un modo llano (y opcionalmente paquetes de idioma), sin romper textos que esperan agentes/CI.
5. **Multi-harness**: los adaptadores cambian seguido (varios commits recientes por payloads de Claude/Codex/Cursor/Grok/agy/OpenCode). El modo proyecto no elimina ese costo; conviene una suite de contrato de payloads por versión y un modo "compatible desconocido" con nota en vez de bloqueo. OpenCode y Grok necesitan registro project-local o excepción global explícita.
6. **Seguridad del modo librería**: `package.json`, lockfile, hooks y `node_modules` son escribibles por el agente (a diferencia de `.pregate/`). Decidir si pasan al conjunto protegido, confiar en CODEOWNERS + `check --ratchet --base` en CI, y qué hace el hook cuando falta el binario pineado (recomendado: error accionable; `uncertainty: "closed"` para fail-closed). Documentar que los hooks son cooperativos, no un sandbox.
7. **Peso y no-Node**: ~118 MiB por binario (~55 MB comprimido) por plataforma; en monorepos usar deduplicación/pnpm y externalizar packs; para Python/Go/Rust sin npm, `init --local` con archivo firmado y paso de CI equivalente.

---

## Anexo — Evidencia citada

- Precisión detallada y palancas L1–L9: `.orderfield/deliverables/precision/report.md` (residual `.orderfield/deliverables/evidence/`; sha256 `4d424c04bd39dfb9c5b4ada0d93bec45365267fef2d2261c4082e0206970ecff`).
- Velocidad medida: `.orderfield/deliverables/speed/report.md` (binario compilado de prueba 123 MB; logs archivados como evidencia del field en `.orderfield/deliverables/evidence/`).
- Documentos base: `docs/benchmarks/hook-latency.md`, `docs/guides/rule-precision.md`, `docs/ARCHITECTURE.md`, `docs/guarantees.md`, `docs/guides/installation.md`, `docs/features/initialization.md`, `docs/features/guided-project-workflow.md`, `docs/features/project-update.md`, `docs/ROADMAP.md`, `minimization-20261129-user-surface.md`.
