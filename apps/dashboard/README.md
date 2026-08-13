# Vibe Conversa Console

Consola operativa de Vibe Conversa construida con React, Vinext y Vite.

## Desarrollo

Desde la raíz del repositorio:

```bash
npm run dev
```

La consola abre en `http://localhost:3000` y envía `/api/*` al orquestador local
en `127.0.0.1:8787`.

## Calidad

```bash
npm run lint --prefix apps/dashboard
npm test --prefix apps/dashboard
```

La base de datos pertenece a la API y es SQLite. El dashboard no usa D1 ni
almacena secretos; sólo consume el estado operativo seguro de la API.
