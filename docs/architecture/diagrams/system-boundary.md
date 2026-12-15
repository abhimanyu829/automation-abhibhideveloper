# Diagrams — system boundary and Phase 1 topology

These diagrams describe what exists **today**, not the target product. They are Markdown with Mermaid
blocks so they render in Git hosts and stay diffable. If a diagram and the code disagree, the code is
right and the diagram must be fixed the same day.

## 1. System boundary: the SaaS platform and Activepieces are separate systems

```mermaid
flowchart LR
    subgraph SaaS["SaaS platform (this repository)"]
        WEB["apps/web<br/>Next.js 16 shell"]
        API["apps/api<br/>NestJS 12 · /api/v1"]
        DB[("SaaS PostgreSQL<br/>saas_migrator / saas_app")]
        REDIS[("SaaS Redis<br/>prefix saas:")]
        STORE[("SaaS private bucket")]
    end

    subgraph AP["Activepieces (separate product, not in this repo)"]
        APAPP["Activepieces application"]
        APDB[("Activepieces database")]
        APQ[("Activepieces queue/cache")]
    end

    BROWSER["User browser"] -->|HTTPS| WEB
    WEB -->|"JSON over /api/v1"| API
    API --> DB
    API --> REDIS
    API --> STORE

    ADAPTER["Activepieces adapter<br/>(Phase 5+, does not exist yet)"]
    API -.->|"future: one adapter, supported APIs only"| ADAPTER
    ADAPTER -.-> APAPP
    APAPP --- APDB
    APAPP --- APQ

    classDef notBuilt stroke-dasharray: 5 5,fill:#fff3cd,stroke:#b8860b;
    class ADAPTER,APAPP,APDB,APQ notBuilt;
```

Solid lines are implemented. Dashed boxes are **not built**: the adapter, the Activepieces deployment, its
database, and its queue are later phases. Phase 1 shares nothing with Activepieces — no database, no
Redis credentials, no bucket, no administrative secret.

## 2. Request path through the API

```mermaid
sequenceDiagram
    autonumber
    participant C as Client
    participant M as RequestId middleware
    participant V as ValidationPipe
    participant H as Controller /health/live
    participant R as HealthService
    participant X as ExceptionMapper
    participant L as pino logger

    C->>M: GET /api/v1/health/live
    M->>M: accept a bounded x-request-id or mint one
    M->>L: bind requestId to the log context
    M->>V: continue
    V->>H: validated request
    H->>R: liveness probe (no dependency calls)
    R-->>H: status ok
    H-->>C: 200 + x-request-id header
    Note over C,X: On an unexpected error the filter returns<br/>a sanitized envelope with the same requestId,<br/>never a stack trace or a connection string.
    H-->>X: thrown error (alternative path)
    X-->>C: sanitized 5xx envelope
```

Readiness (`/api/v1/health/ready`) follows the same path but asks PostgreSQL, Redis, and object storage for
a bounded-timeout probe; a required dependency being down makes readiness fail while liveness still
reports the process alive.

## 3. Local development topology (Docker Compose)

```mermaid
flowchart TB
    subgraph host["Developer machine"]
        DEVWEB["pnpm dev:web<br/>127.0.0.1:3000"]
        DEVAPI["pnpm dev:api<br/>127.0.0.1:3001"]
    end

    subgraph compose["compose.yaml — project saas-platform"]
        PG["postgres:18.7-alpine3.25<br/>127.0.0.1:55832"]
        RD["redis:8.12.2-alpine3.23<br/>127.0.0.1:56379"]
        S3["versity/versitygw:v1.12.0<br/>127.0.0.1:59000"]
        V1[("saas-platform-postgres-data")]
        V2[("saas-platform-redis-data")]
        V3[("saas-platform-object-data")]
    end

    DEVWEB --> DEVAPI
    DEVAPI --> PG
    DEVAPI --> RD
    DEVAPI --> S3
    PG --- V1
    RD --- V2
    S3 --- V3
```

Every published port is bound to `127.0.0.1`; nothing in this stack is reachable from the network. The
named volumes are what make `pnpm infra:down` non-destructive and `pnpm infra:reset` explicitly destructive.

## 4. Data boundaries inside the single PostgreSQL instance

```mermaid
flowchart LR
    MIG["saas_migrator<br/>owns DDL"] -->|"runs migrations"| SCH["schema: public<br/>schema_migrations, platform_metadata"]
    APP["saas_app<br/>DML only · NOBYPASSRLS"] -->|"runtime queries"| SCH
    MIG -.->|"never at runtime"| APP
    FUTURE["Future tenant tables<br/>(Phase 3+, not created)"] -.-> SCH
```

Two roles, one owner: the migration role can change structure, the runtime role can only read and write
rows. Neither is a superuser. There is no tenant table, no user table, and no billing table in Phase 1 —
`schema_migrations` and `platform_metadata` exist to prove the migration and connectivity path works.

## Keeping these honest

- `P1-DOC-004` asserts the environment matrix still contains the three loopback ports used above.
- `P1-INF-004` asserts the Compose bindings stay on `127.0.0.1`.
- `P1-REP-003` asserts no Activepieces source, package, or submodule has entered this repository.
- `P1-API-003` asserts the `/api/v1` prefix, which every diagram in section 2 depends on.
