# Despliegue permanente de Vibe Conversa

## Destino recomendado

Un VPS Ubuntu con al menos 2 vCPU, 4 GB de RAM y 30 GB de disco. Esta forma de
hosting mantiene Chromium, OpenWA, scheduler y SQLite funcionando continuamente.

## Requisitos

- dominio o subdominio apuntando a la IP del VPS;
- Docker Engine con Compose;
- puertos 80 y 443 abiertos;
- repositorio clonado en el servidor;
- número dedicado de WhatsApp Business.

## Configuración

1. Copia `.env.production.example` como `.env.production`.
2. Configura `APP_DOMAIN`, datos bancarios y la clave de OpenAI.
   Mantén `CONTACT_POLICY=all_inbound` para atención pública o usa `allowlist`
   durante el QA. El modelo económico predeterminado es `gpt-5-nano`.
3. Genera el hash de acceso:

   ```bash
   docker run --rm caddy:2-alpine caddy hash-password --plaintext 'TU_PASSWORD'
   ```

4. Guarda el resultado en `ADMIN_PASSWORD_HASH`.
5. Arranca la aplicación:

   ```bash
   docker compose up -d --build
   ```

6. Abre el dominio, inicia sesión y escanea el QR.

## Persistencia

El volumen `vibe_conversa_data` contiene:

- base SQLite;
- llave AES local;
- sesión OpenWA;
- assets de los flujos;
- comprobantes procesados.

No recrees el volumen en una actualización. Realiza un respaldo antes de cada
cambio importante:

```bash
docker run --rm -v vibe-conversa_vibe_conversa_data:/data -v "$PWD":/backup alpine \
  tar czf /backup/vibe-conversa-data.tgz -C /data .
```

## Actualización

```bash
git pull --ff-only
docker compose up -d --build
docker compose ps
```

## Controles obligatorios

- Mantén el kill switch encendido durante el primer enlace.
- Conserva Preview hasta completar el E2E real.
- No publiques 3000 ni 8787 directamente.
- Restringe SSH por llave y activa firewall.
- Nunca guardes `.env.production` ni el volumen en Git.
- Revisa manualmente todo pago antes de marcarlo `RECONCILED`.
