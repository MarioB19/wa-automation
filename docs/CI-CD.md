# CI/CD autónomo de Vibe Conversa

## Alcance

Este pipeline opera el **POC experimental** de respuesta a leads con OpenWA. La
automatización del despliegue no convierte el transporte no oficial en una
solución definitiva ni elimina el riesgo de desconexión o restricción de
WhatsApp. Su objetivo es que cambios aprobados en `main` lleguen a la única VM
de forma reproducible, auditable y reversible sin pedirle credenciales a
Brandon en cada publicación.

```text
push a main
    │
    ▼
CI: tests + build + Compose + scripts
    │ sólo si pasa
    ▼
GitHub OIDC ── identidad temporal ──► Google Cloud / IAP
    │                                  (sin llave JSON)
    ▼
artefacto del SHA + checksum ───────► VM única
                                       ├─ build con app anterior online
                                       ├─ pausa breve + backup del volumen
                                       ├─ inicia imagen nueva
                                       ├─ health API + dashboard + HTTPS
                                       └─ rollback automático si falla
```

## Contrato operativo

- `.github/workflows/ci.yml` valida cada PR y cada push a `main`.
- `.github/workflows/deploy-production.yml` sólo se activa automáticamente
  cuando CI termina correctamente para un push a `main`.
- Los disparos manuales también exigen `refs/heads/main`; un SHA de despliegue
  debe ser ancestro verificado del `main` remoto. La condición OIDC repite esa
  restricción en Google Cloud, de modo que cambiar sólo el YAML no la evita.
- El workflow empaqueta exactamente el SHA validado mediante `git archive`; la
  VM no necesita un token de GitHub ni hacer `git pull`.
- GitHub obtiene una credencial de minutos mediante Workload Identity
  Federation. No existe una service-account key descargable.
- `concurrency: vibe-conversa-production` serializa despliegues y rollbacks. En
  la VM, `flock` aporta un segundo bloqueo contra ejecuciones simultáneas.
- Los secretos de aplicación nunca viajan por Actions. Permanecen en
  `/etc/vibe-conversa/.env.production`, modo `0600`.
- SQLite, llave local, sesión OpenWA, assets y comprobantes permanecen en el
  volumen Docker existente. Un despliegue nunca lo recrea ni lo elimina.

## Variables de GitHub requeridas

Son **Repository variables**, no Secrets:

| Variable | Valor de este entorno |
|---|---|
| `GCP_PROJECT_ID` | `vibe-conversa-prod` |
| `GCP_VM_ZONE` | `us-east1-d` |
| `GCP_VM_NAME` | `vibe-conversa-prod` |
| `GCP_WORKLOAD_IDENTITY_PROVIDER` | recurso completo que entrega el bootstrap |
| `GCP_DEPLOY_SERVICE_ACCOUNT` | correo que entrega el bootstrap |
| `PRODUCTION_DEPLOY_ENABLED` | `false` durante bootstrap; `true` al activarlo |

No se configura `OPENAI_API_KEY`, contraseña del panel ni información bancaria
en GitHub.

## Bootstrap único

El bootstrap necesita una sesión de propietario/administrador una sola vez.
Después de completarlo, los pushes a `main` no requieren intervención.

### 1. Crear la identidad keyless y el túnel IAP

Desde una terminal autenticada con `gcloud` y, opcionalmente, `gh`:

```bash
./scripts/bootstrap-gcp-cicd.sh \
  --project vibe-conversa-prod \
  --zone us-east1-d \
  --instance vibe-conversa-prod \
  --repository MarioB19/wa-automation \
  --operator-email TU_CORREO_GOOGLE \
  --configure-github \
  --apply
```

Sin `--configure-github`, el script imprime el provider y service account; crea
manualmente las seis variables de la tabla en **GitHub → Settings → Secrets
and variables → Actions → Variables**.

Por seguridad, `--configure-github` deja `PRODUCTION_DEPLOY_ENABLED=false`; así
subir estos workflows antes de preparar el host no intenta tocar producción.

El script:

1. crea una service account dedicada;
2. crea un provider OIDC restringido al repositorio y a
   `refs/heads/main`;
3. concede `compute.viewer`, `compute.osAdminLogin` e
   `iap.tunnelResourceAccessor`, más `iam.serviceAccountUser` sobre la service
   account adjunta a la VM cuando existe;
4. concede primero IAP + OS Admin Login al operador humano indicado, activa OS
   Login sólo en esta VM y prueba una conexión real; si falla, restaura
   inmediatamente el acceso por metadata keys;
5. permite SSH desde el rango oficial de IAP únicamente hacia una etiqueta de
   esta VM.

`--operator-email` puede omitirse y se tomará la cuenta activa de `gcloud`. El
script no elimina reglas SSH anteriores para evitar un lockout. Después de
validar un despliegue por IAP, audita y retira por separado cualquier regla que
exponga el puerto 22 a `0.0.0.0/0`.

### 2. Preparar los directorios de la VM

Transfiere el bootstrap desde una copia confiable del repositorio:

```bash
gcloud compute scp scripts/bootstrap-deploy-host.sh \
  vibe-conversa-prod:/tmp/ \
  --project vibe-conversa-prod \
  --zone us-east1-d \
  --tunnel-through-iap

gcloud compute ssh vibe-conversa-prod \
  --project vibe-conversa-prod \
  --zone us-east1-d \
  --tunnel-through-iap \
  --command 'sudo bash /tmp/bootstrap-deploy-host.sh'
```

El script detecta el `.env.production` del Compose actual y lo copia sin
mostrar valores. También archiva el commit y etiqueta la imagen que ya están
corriendo como el primer release de rollback, sin reiniciar contenedores. Si no
puede detectar las rutas, ejecuta la segunda orden agregando:

```text
--source-env /ruta/actual/.env.production \
--current-project-dir /ruta/actual/del/repositorio
```

El bootstrap no reinicia ni reemplaza la aplicación existente.

### 3. Validar el primer despliegue

Cuando el host anterior termine correctamente, habilita el pipeline:

```bash
gh variable set PRODUCTION_DEPLOY_ENABLED \
  --repo MarioB19/wa-automation \
  --body true
```

En GitHub abre **Actions → Deploy production → Run workflow**. Esta ejecución
manual usa el SHA actual de `main`; también sirve para el primer corte al nuevo
esquema de releases. Comprueba en el log:

- checksum válido;
- respaldo creado bajo `/var/backups/vibe-conversa/`;
- contenedor `app` en `healthy`;
- API, dashboard y endpoint HTTPS disponibles;
- mensaje `release <sha> is healthy and active`.

Después de esa primera validación, cada CI exitoso de `main` despliega solo.

## Secuencia y rollback

El script `scripts/deploy-release.sh` hace lo siguiente:

1. valida SHA, checksum, rutas, permisos del env y configuración Compose;
2. extrae el release de forma inmutable en
   `/opt/vibe-conversa-deploy/releases/<sha>`;
3. construye la imagen mientras la versión actual sigue atendiendo;
4. etiqueta la imagen anterior para rollback;
5. detiene brevemente `app` y crea un `tar.gz` consistente del volumen;
6. inicia la imagen nueva contra el mismo volumen;
7. espera el healthcheck de Docker y prueba API + dashboard desde el
   contenedor;
8. verifica Caddy y HTTPS;
9. sólo entonces cambia el enlace `current`.

Si falla cualquier paso después de detener la versión anterior, el trap vuelve
a levantar automáticamente la imagen anterior y comprueba su salud. El job
queda rojo aunque el rollback sea exitoso, para que el incidente sea visible.

El rollback automático es de **aplicación**, no de datos. Restaurar un backup
podría borrar conversaciones recibidas después de la copia y por eso nunca es
automático. Un cambio futuro que haga una migración no retrocompatible de
SQLite debe incluir un plan de migración reversible antes de fusionarse.

## Rollback manual

Usa **Actions → Roll back production → Run workflow**:

- SHA vacío: vuelve al release `previous`;
- SHA completo: vuelve a un release desplegado que todavía exista en la VM.

El proceso reutiliza la misma autenticación OIDC, exclusión mutua y healthcheck.
No restaura ni borra el volumen. Si el release elegido no queda saludable,
recupera automáticamente el release que estaba activo.

También puede ejecutarse en la VM:

```bash
sudo bash /opt/vibe-conversa-deploy/current/scripts/rollback-release.sh
```

## Verificación y observabilidad

Estado sin secretos:

```bash
sudo cat /opt/vibe-conversa-deploy/state/last-successful
sudo readlink -f /opt/vibe-conversa-deploy/current
sudo docker ps --filter label=com.docker.compose.project=vibe-conversa
sudo docker logs --tail 150 vibe-conversa-app-1
```

La compuerta de deploy verifica salud técnica. No exige `serverReady=true` ni
`phoneReady=true`, porque assets, configuración comercial, kill switch y QR son
compuertas operativas del experimento y pueden estar intencionalmente
pendientes. Revísalas desde el panel o con `npm run preflight` antes de atender
leads reales.

## Límites actuales

- Una sola instancia implica una pausa breve mientras se respalda SQLite y la
  sesión persistente. No es zero-downtime.
- Los releases, imágenes y respaldos no se eliminan automáticamente para no
  destruir evidencia o la única copia recuperable. Vigila disco y define una
  política de retención antes de aumentar la frecuencia de despliegue.
- CI/CD cubre publicación y rollback de software; no publica flujos, no conecta
  el QR, no desactiva el kill switch y no habilita campañas.

## Referencias de seguridad

- [GitHub Actions: referencia OIDC](https://docs.github.com/en/actions/reference/security/oidc)
- [Google Auth Action: Workload Identity Federation](https://github.com/google-github-actions/auth)
- [Google Cloud: IAP TCP forwarding](https://cloud.google.com/iap/docs/using-tcp-forwarding)
- [Google Cloud: configurar OS Login](https://cloud.google.com/compute/docs/oslogin/set-up-oslogin)
