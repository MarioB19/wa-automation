#!/usr/bin/env bash
set -Eeuo pipefail

# One-time bootstrap for keyless GitHub Actions -> GCE access.
# Nothing is changed unless --apply is present. Run from an authenticated
# operator machine, never from a GitHub Actions runner.

project_id=""
zone=""
instance=""
github_repository="MarioB19/wa-automation"
pool_id="github-actions"
provider_id="wa-automation-main"
service_account_id="vibe-conversa-deployer"
operator_email=""
configure_github=false
apply=false

usage() {
  cat <<'EOF'
Usage: scripts/bootstrap-gcp-cicd.sh \
  --project <gcp-project-id> \
  --zone <compute-zone> \
  --instance <vm-name> \
  [--repository owner/repository] \
  [--operator-email current-admin@example.com] \
  [--configure-github] \
  --apply

The script creates a Workload Identity Federation provider restricted to
push/workflow runs on refs/heads/main of the selected repository, grants a
dedicated service account IAP + OS Admin Login access, and permits IAP SSH to
the selected VM. --configure-github writes non-secret repository variables
with the authenticated gh CLI.
EOF
}

fail() {
  printf '[bootstrap-gcp] ERROR: %s\n' "$*" >&2
  exit 1
}

while (($#)); do
  case "$1" in
    --project)
      project_id="${2:-}"
      shift 2
      ;;
    --zone)
      zone="${2:-}"
      shift 2
      ;;
    --instance)
      instance="${2:-}"
      shift 2
      ;;
    --repository)
      github_repository="${2:-}"
      shift 2
      ;;
    --operator-email)
      operator_email="${2:-}"
      shift 2
      ;;
    --configure-github)
      configure_github=true
      shift
      ;;
    --apply)
      apply=true
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      usage >&2
      fail "unknown argument: $1"
      ;;
  esac
done

[[ "$project_id" =~ ^[a-z][a-z0-9-]{4,28}[a-z0-9]$ ]] || fail "invalid or missing --project"
[[ "$zone" =~ ^[a-z0-9-]+$ ]] || fail "invalid or missing --zone"
[[ "$instance" =~ ^[a-z]([-a-z0-9]*[a-z0-9])?$ ]] || fail "invalid or missing --instance"
[[ "$github_repository" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || fail "invalid GitHub repository"

for required_command in gcloud python3; do
  command -v "$required_command" >/dev/null || fail "$required_command is required"
done
if [[ "$configure_github" == true ]]; then
  command -v gh >/dev/null || fail "gh is required with --configure-github"
fi

if [[ "$apply" != true ]]; then
  printf '[bootstrap-gcp] Dry run only. Target: %s · %s · %s · %s\n' \
    "$project_id" "$zone" "$instance" "$github_repository"
  printf '[bootstrap-gcp] Re-run with --apply after reviewing the target.\n'
  exit 0
fi

gcloud compute instances describe "$instance" --project "$project_id" --zone "$zone" >/dev/null
if [[ -z "$operator_email" ]]; then
  operator_email="$(gcloud auth list --filter=status:ACTIVE --format='value(account)' | head -n 1)"
fi
[[ "$operator_email" =~ ^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+$ ]] || fail "could not resolve a human operator email"
[[ "$operator_email" != *.gserviceaccount.com ]] || fail "--operator-email must be a human break-glass account"
operator_member="user:$operator_email"

project_number="$(gcloud projects describe "$project_id" --format='value(projectNumber)')"
[[ "$project_number" =~ ^[0-9]+$ ]] || fail "could not resolve the project number"

service_account_email="$service_account_id@$project_id.iam.gserviceaccount.com"
pool_resource="projects/$project_number/locations/global/workloadIdentityPools/$pool_id"
provider_resource="$pool_resource/providers/$provider_id"
expected_provider_condition="assertion.repository=='$github_repository' && assertion.ref=='refs/heads/main'"

gcloud services enable \
  compute.googleapis.com \
  iap.googleapis.com \
  iamcredentials.googleapis.com \
  sts.googleapis.com \
  --project "$project_id"

if ! gcloud iam service-accounts describe "$service_account_email" --project "$project_id" >/dev/null 2>&1; then
  gcloud iam service-accounts create "$service_account_id" \
    --project "$project_id" \
    --display-name 'Vibe Conversa GitHub deployer'
fi

if ! gcloud iam workload-identity-pools describe "$pool_id" --project "$project_id" --location global >/dev/null 2>&1; then
  gcloud iam workload-identity-pools create "$pool_id" \
    --project "$project_id" \
    --location global \
    --display-name 'GitHub Actions'
fi

if ! gcloud iam workload-identity-pools providers describe "$provider_id" \
  --project "$project_id" --location global --workload-identity-pool "$pool_id" >/dev/null 2>&1; then
  gcloud iam workload-identity-pools providers create-oidc "$provider_id" \
    --project "$project_id" \
    --location global \
    --workload-identity-pool "$pool_id" \
    --display-name 'wa-automation main' \
    --issuer-uri 'https://token.actions.githubusercontent.com' \
    --attribute-mapping 'google.subject=assertion.sub,attribute.repository=assertion.repository,attribute.ref=assertion.ref' \
    --attribute-condition "$expected_provider_condition"
fi

actual_provider_condition="$(gcloud iam workload-identity-pools providers describe "$provider_id" \
  --project "$project_id" --location global --workload-identity-pool "$pool_id" \
  --format='value(attributeCondition)')"
[[ "$actual_provider_condition" == "$expected_provider_condition" ]] || fail "existing OIDC provider is not restricted to this repository and main"

gcloud iam service-accounts add-iam-policy-binding "$service_account_email" \
  --project "$project_id" \
  --role roles/iam.workloadIdentityUser \
  --member "principalSet://iam.googleapis.com/$pool_resource/attribute.repository/$github_repository" \
  >/dev/null

for project_role in roles/compute.viewer roles/compute.osAdminLogin roles/iap.tunnelResourceAccessor; do
  gcloud projects add-iam-policy-binding "$project_id" \
    --member "serviceAccount:$service_account_email" \
    --role "$project_role" \
    --condition=None \
    >/dev/null
  gcloud projects add-iam-policy-binding "$project_id" \
    --member "$operator_member" \
    --role "$project_role" \
    --condition=None \
    >/dev/null
done

vm_service_account="$(gcloud compute instances describe "$instance" \
  --project "$project_id" --zone "$zone" \
  --format='value(serviceAccounts[0].email)')"
if [[ -n "$vm_service_account" ]]; then
  gcloud iam service-accounts add-iam-policy-binding "$vm_service_account" \
    --project "$project_id" \
    --member "serviceAccount:$service_account_email" \
    --role roles/iam.serviceAccountUser \
    >/dev/null
  gcloud iam service-accounts add-iam-policy-binding "$vm_service_account" \
    --project "$project_id" \
    --member "$operator_member" \
    --role roles/iam.serviceAccountUser \
    >/dev/null
fi

iap_tag="vibe-conversa-iap-ssh"
gcloud compute instances add-tags "$instance" \
  --project "$project_id" \
  --zone "$zone" \
  --tags "$iap_tag" \
  >/dev/null

network_uri="$(gcloud compute instances describe "$instance" \
  --project "$project_id" --zone "$zone" \
  --format='value(networkInterfaces[0].network)')"
network_name="${network_uri##*/}"
[[ "$network_name" =~ ^[a-z]([-a-z0-9]*[a-z0-9])?$ ]] || fail "could not resolve the VPC network"

firewall_rule="vibe-conversa-allow-iap-ssh"
if ! gcloud compute firewall-rules describe "$firewall_rule" --project "$project_id" >/dev/null 2>&1; then
  gcloud compute firewall-rules create "$firewall_rule" \
    --project "$project_id" \
    --network "$network_name" \
    --direction INGRESS \
    --action ALLOW \
    --rules tcp:22 \
    --source-ranges 35.235.240.0/20 \
    --target-tags "$iap_tag" \
    --description 'SSH only through Google IAP for Vibe Conversa CI/CD'
fi

# Enable OS Login only on this VM, after preserving IAP + sudo access for the
# active human operator. If the break-glass login cannot be proven, restore
# metadata-key login immediately instead of leaving the operator locked out.
previous_oslogin_value="$(gcloud compute instances describe "$instance" \
  --project "$project_id" \
  --zone "$zone" \
  --format=json | python3 -c '
import json
import sys

instance = json.load(sys.stdin)
items = instance.get("metadata", {}).get("items", [])
print(next((item.get("value", "") for item in items if item.get("key") == "enable-oslogin"), ""))
')"
gcloud compute instances add-metadata "$instance" \
  --project "$project_id" \
  --zone "$zone" \
  --metadata enable-oslogin=TRUE \
  >/dev/null

operator_login_ok=false
for _ in {1..6}; do
  if gcloud compute ssh "$instance" \
    --project "$project_id" \
    --zone "$zone" \
    --tunnel-through-iap \
    --quiet \
    --command true >/dev/null 2>&1; then
    operator_login_ok=true
    break
  fi
  sleep 10
done
if [[ "$operator_login_ok" != true ]]; then
  if [[ -n "$previous_oslogin_value" ]]; then
    gcloud compute instances add-metadata "$instance" \
      --project "$project_id" \
      --zone "$zone" \
      --metadata "enable-oslogin=$previous_oslogin_value" \
      >/dev/null
  else
    gcloud compute instances remove-metadata "$instance" \
      --project "$project_id" \
      --zone "$zone" \
      --keys enable-oslogin \
      >/dev/null
  fi
  fail "OS Login validation failed and the previous SSH metadata setting was restored"
fi

if [[ "$configure_github" == true ]]; then
  gh variable set GCP_PROJECT_ID --repo "$github_repository" --body "$project_id"
  gh variable set GCP_VM_ZONE --repo "$github_repository" --body "$zone"
  gh variable set GCP_VM_NAME --repo "$github_repository" --body "$instance"
  gh variable set GCP_WORKLOAD_IDENTITY_PROVIDER --repo "$github_repository" --body "$provider_resource"
  gh variable set GCP_DEPLOY_SERVICE_ACCOUNT --repo "$github_repository" --body "$service_account_email"
  gh variable set PRODUCTION_DEPLOY_ENABLED --repo "$github_repository" --body false
fi

printf '[bootstrap-gcp] Keyless CI/CD identity is ready.\n'
printf '[bootstrap-gcp] GCP_WORKLOAD_IDENTITY_PROVIDER=%s\n' "$provider_resource"
printf '[bootstrap-gcp] GCP_DEPLOY_SERVICE_ACCOUNT=%s\n' "$service_account_email"
printf '[bootstrap-gcp] No service-account JSON key was created.\n'
printf '[bootstrap-gcp] Break-glass IAP login verified for %s.\n' "$operator_email"
printf '[bootstrap-gcp] Validate IAP access before removing any pre-existing broad SSH firewall rule.\n'
