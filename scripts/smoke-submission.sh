#!/usr/bin/env bash
# Exercises the browser submission agent end to end against a public test form.
# Requires the API to run with SUBMISSION_ALLOWED_DOMAINS including the portal's domain, e.g.
#   SUBMISSION_ALLOWED_DOMAINS=httpbin.org node apps/api/dist/main.js
# Usage: scripts/smoke-submission.sh [portal-url] [api-base]
set -eu
PORTAL="${1:-https://httpbin.org/forms/post}"
API="${2:-http://127.0.0.1:4000/api/v1}"
JAR="$(mktemp)"
trap 'rm -f "$JAR"' EXIT
csrf() { awk '$6=="sp_csrf"{print $7}' "$JAR" | tail -1; }
c() { local m="$1" p="$2"; shift 2; curl -sS -b "$JAR" -c "$JAR" -X "$m" -H "x-csrf-token: $(csrf)" -H 'content-type: application/json' "$@" "$API$p"; echo; }
py() { python3 -c "import json,sys; d=json.load(sys.stdin); $1"; }

c GET /auth/csrf >/dev/null
c POST /auth/register -d "{\"email\":\"submit+$(date +%s)@example.org\",\"password\":\"SmokeTest-Passw0rd\",\"acceptTerms\":true}" >/dev/null
c PATCH /privacy/permissions -d '{"scopes":{"personal_information":true,"academic_qualifications":true,"applications":true},"automation":{"backgroundDiscovery":true,"autoEligibility":true,"browserAutomation":true,"emailIntegration":false}}' >/dev/null
c PATCH /profile -d '{"personal":{"fullName":"Amara Okafor","email":"amara@example.org"}}' >/dev/null
c POST /profile/records/education -d '{"degreeName":"MSc Hydrology","institution":"University of Ibadan","startDate":"2021","endDate":"2023"}' >/dev/null
OPP="$(c GET '/opportunities?status=open&pageSize=1' | py 'print(d["items"][0]["_id"])')"
APP="$(c POST /applications -d "{\"opportunityId\":\"$OPP\"}" | py 'print(d["_id"])')"
c PATCH "/applications/$APP" -d "{\"portalUrl\":\"$PORTAL\"}" >/dev/null
c POST "/applications/$APP/documents" -d '{"type":"academic_cv"}' >/dev/null
c POST "/applications/$APP/documents" -d '{"type":"statement_of_purpose","content":"I hold an MSc in Hydrology from the University of Ibadan."}' >/dev/null
for D in $(c GET "/applications/$APP" | py '[print(f"{x["_id"]}:{x["currentVersion"]}") for x in d["documents"]]'); do c POST "/applications/$APP/documents/${D%%:*}/approve/${D##*:}" >/dev/null; done
echo "== quality:   $(c POST "/applications/$APP/quality-check" | py 'print(d["summary"])')"
H="$(c GET "/applications/$APP/content-hash" | py 'print(d["contentHash"])')"
A="$(c POST "/applications/$APP/approve" -d "{\"kind\":\"final_submission\",\"statement\":\"I have reviewed everything and authorise this exact submission.\",\"contentHash\":\"$H\"}")"; echo "== approval:  $(echo "$A" | py "print(d.get(\"status\") or d)")"
P="$(c POST "/applications/$APP/submission/prepare")"
echo "== prepare:   $(echo "$P" | py 'print(d["summary"])')"
SID="$(echo "$P" | py 'print(d["submissionId"])')"
echo "== submit:    $(c POST "/applications/$APP/submit" -d "{\"submissionId\":\"$SID\"}")"
echo "== resubmit:  $(c POST "/applications/$APP/submit" -d "{\"submissionId\":\"$SID\"}")"
echo "== status:    $(c GET "/applications/$APP" | py 'print(d["status"], [(s["status"], s.get("error")) for s in d["submissions"]][:1])')"
for i in 0 1 2; do curl -sS -b "$JAR" -o "/tmp/sp-submission-$i.png" -w "== screenshot $i: %{http_code}\n" "$API/applications/$APP/submissions/$SID/screenshots/$i"; done
