#!/usr/bin/env bash
# End-to-end smoke test against a running API. Usage: scripts/smoke.sh path/to/cv.(pdf|docx) [api-base]
set -eu
CV="${1:?CV file required}"
API="${2:-http://127.0.0.1:4000/api/v1}"
JAR="$(mktemp)"
EMAIL="smoke+$(date +%s)@example.org"
trap 'rm -f "$JAR"' EXIT

csrf() { awk '$6=="sp_csrf"{print $7}' "$JAR" | tail -1; }
call() { local m="$1" p="$2"; shift 2; curl -sS -b "$JAR" -c "$JAR" -X "$m" -H "x-csrf-token: $(csrf)" "$@" "$API$p"; echo; }
t() { python3 -c "import sys; print(sys.stdin.read()[:$1])"; }
json() { call "$1" "$2" -H 'content-type: application/json' ${3:+-d "$3"}; }

call GET /auth/csrf >/dev/null
echo "== register $EMAIL"; json POST /auth/register "{\"email\":\"$EMAIL\",\"password\":\"SmokeTest-Passw0rd\",\"name\":\"Smoke Test\",\"acceptTerms\":true}" | t 300; echo
echo "== grant permissions"; json PATCH /privacy/permissions '{"scopes":{"personal_information":true,"academic_qualifications":true,"research_publications":true,"research_interests":true,"employment_history":true,"skills_achievements":true,"financial_information":true,"applications":true,"communications":true}}' | t 200; echo
echo "== upload CV"; call POST /cv/upload -F "file=@$CV;type=application/octet-stream" -F consent=true | t 400; echo
for _ in $(seq 1 30); do
  S="$(call GET /cv/status)"; ST="$(echo "$S" | python3 -c 'import json,sys; print((json.load(sys.stdin) or {}).get("status",""))')"
  echo "   status: $ST"; [[ "$ST" == awaiting_review || "$ST" == failed ]] && break; sleep 1
done
echo "== extracted profile"; call GET /cv/extracted-profile | python3 -c 'import json,sys; d=json.load(sys.stdin); print({k:(len(v) if isinstance(v,list) else v) for k,v in d.get("sections",{}).items()}); print("missing:", d.get("missingFields")); print("personal:", {k:(v or {}).get("value") for k,v in (d.get("personal") or {}).items()})'
echo "== confirm all"; json POST /cv/confirm '{"records":[],"confirmAllRemaining":true}' | t 300; echo
echo "== answer questions"
json POST /profile/records/researchInterests '{"topic":"flood forecasting"}' | t 150; echo
json PATCH /profile '{"goals":{"targetDegreeLevels":["phd"],"targetCountries":["United Kingdom"],"estimatedAnnualCost":{"amount":30000,"currency":"GBP"}}}' | t 150; echo
echo "== completeness"; call GET /profile/completeness | t 300; echo
echo "== next question"; call GET /profile/next-question | t 300; echo
echo "== gap analysis"; json POST /cv/gap-analysis '{}' | t 600; echo
echo "== research refresh"; json POST /research/refresh | t 400; echo
echo "== supervisors"; call GET '/research/supervisors?pageSize=3' | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d.get("counts")); [print(" -", m["name"], "|", m.get("institution"), "|", m["score"]) for m in d.get("items",[])]'
echo "== strategy"; json POST /strategy | t 400; echo
echo "== eligibility + recommended"; json POST /eligibility/assess '{}' | t 200; echo
OPP="$(call GET '/opportunities/recommended?pageSize=1' | python3 -c 'import json,sys; d=json.load(sys.stdin); i=d.get("items") or []; print(i[0]["opportunityId"]["_id"] if i else "")')"
if [[ -n "$OPP" ]]; then
  echo "== create application for $OPP"
  APP="$(json POST /applications "{\"opportunityId\":\"$OPP\"}" | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d.get("_id","")); print("   suggested:", d.get("suggestedDocuments"), file=sys.stderr)')"
  echo "== academic CV (deterministic)"; json POST "/applications/$APP/documents" '{"type":"academic_cv"}' | t 200; echo
  echo "== applicant-written statement"; json POST "/applications/$APP/documents" '{"type":"statement_of_purpose","wordLimit":500,"content":"I hold an MSc in Hydrology from the University of Ibadan and research flood forecasting. I won 3 prizes in 1999."}' | t 600; echo
  echo "== quality check (expect blockers: unapproved docs, unsupported figures)"; json POST "/applications/$APP/quality-check" | t 700; echo
  for D in $(call GET "/applications/$APP" | python3 -c 'import json,sys; [print(f"{d["_id"]}:{d["currentVersion"]}") for d in json.load(sys.stdin)["documents"] if d["status"]!="archived"]'); do
    json POST "/applications/$APP/documents/${D%%:*}/approve/${D##*:}" | t 120; echo
  done
  echo "== quality check after approval"; json POST "/applications/$APP/quality-check" | t 500; echo
  HASH="$(call GET "/applications/$APP/content-hash" | python3 -c 'import json,sys; print(json.load(sys.stdin)["contentHash"])')"
  echo "== final approval"; json POST "/applications/$APP/approve" "{\"kind\":\"final_submission\",\"statement\":\"I have reviewed every document and authorise submission of this exact content.\",\"contentHash\":\"$HASH\"}" | python3 -c 'import json,sys; d=json.load(sys.stdin); print("   status:", d.get("status"), d.get("message",""))'
  echo "== portal analysis (submission prepare)"; json POST "/applications/$APP/submission/prepare" | t 400; echo
  echo "== guarded transition must fail"; json POST "/applications/$APP/status" '{"to":"submitted"}' | t 200; echo
fi
echo "== agent activity"; call GET '/agents/activity?pageSize=10' | python3 -c 'import json,sys; [print(" -", r["agent"], r["task"], r["status"], str(r.get("result") or r.get("error") or "")[:90]) for r in json.load(sys.stdin).get("items",[])]'
echo "== audit"; call GET '/privacy/audit?pageSize=5' | t 400; echo
