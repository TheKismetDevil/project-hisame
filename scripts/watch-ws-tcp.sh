#!/usr/bin/env bash
set -euo pipefail

# Lightweight read-only TCP socket + host CPU/IOwait probe for hisame-live-collector.
# Designed for BT Panel (宝塔面板) host Node deployments and Docker Compose containers.
# Correlates kernel Recv-Q / Send-Q / RTT / retrans / lastrcv directly with collector
# `local_port` values logged in stdout & data/health.json.

HEALTH_FILE="./data/health.json"
OUT_FILE="./data/diagnostics/tcp_probe.jsonl"
INTERVAL_SEC="1"
MAX_MB="20"
KEEP_FILES="3"
CONTAINER_NAME="hisame-live-collector"
FORCE_MODE="auto" # auto | host | container

usage() {
  cat <<'EOF'
Usage: bash scripts/watch-ws-tcp.sh [options]
  --health-file <path>   Path to collector health.json (default: ./data/health.json)
  --out <path>           Output JSONL file (default: ./data/diagnostics/tcp_probe.jsonl)
  --interval <sec>       Sampling interval in seconds (default: 1)
  --max-mb <mb>          Max file size in MB before rotation (default: 20)
  --keep <n>             Number of rotated archives to keep (default: 3)
  --container <name>     Docker container name for auto/container mode (default: hisame-live-collector)
  --host                 Force host mode (BT Panel / PM2 / bare node)
  -h, --help             Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --health-file) HEALTH_FILE="${2:?}"; shift 2 ;;
    --out) OUT_FILE="${2:?}"; shift 2 ;;
    --interval) INTERVAL_SEC="${2:?}"; shift 2 ;;
    --max-mb) MAX_MB="${2:?}"; shift 2 ;;
    --keep) KEEP_FILES="${2:?}"; shift 2 ;;
    --container) CONTAINER_NAME="${2:?}"; FORCE_MODE="container"; shift 2 ;;
    --host) FORCE_MODE="host"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

if ! command -v ss >/dev/null 2>&1; then
  echo "Error: 'ss' (iproute2) is required but not installed." >&2
  exit 1
fi

OUT_DIR="$(dirname "$OUT_FILE")"
mkdir -p "$OUT_DIR"

STOP_REQUESTED=0
trap 'STOP_REQUESTED=1' INT TERM

MAX_BYTES=$((MAX_MB * 1024 * 1024))

rotate_if_needed() {
  [[ -f "$OUT_FILE" ]] || return 0
  local sz
  sz=$(wc -c < "$OUT_FILE" 2>/dev/null || echo 0)
  sz="${sz//[[:space:]]/}"
  if [[ -n "$sz" ]] && (( sz >= MAX_BYTES )); then
    local i
    for (( i = KEEP_FILES; i >= 2; i-- )); do
      local prev=$((i - 1))
      [[ -f "${OUT_FILE}.${prev}" ]] && mv -f "${OUT_FILE}.${prev}" "${OUT_FILE}.${i}"
    done
    mv -f "$OUT_FILE" "${OUT_FILE}.1"
  fi
}

read_health_meta() {
  TARGET_PID=""
  PRIMARY_PORT=""
  SECONDARY_PORT=""
  [[ -r "$HEALTH_FILE" ]] || return 0
  local parsed
  parsed=$(awk '
    function colon_int(s,    v) {
      v = substr(s, RSTART, RLENGTH)
      sub(/^.*:/, "", v)
      gsub(/[^0-9]/, "", v)
      return v
    }
    BEGIN { pid=""; p1=""; p2=""; in_ws=0; in_sec=0; }
    {
      line = $0
      if (!in_ws && !in_sec && pid == "" && match(line, /"pid"[ \t]*:[ \t]*[0-9]+/)) {
        pid = colon_int(line)
      }
      if (match(line, /"ws"[ \t]*:[ \t]*\{/)) {
        in_ws = 1; in_sec = 0;
      } else if (in_ws && match(line, /"secondary"[ \t]*:[ \t]*\{/)) {
        in_sec = 1;
      } else if (in_ws && match(line, /"diagnostics"[ \t]*:/)) {
        in_ws = 0; in_sec = 0;
      }
      if (in_ws && !in_sec && p1 == "" && match(line, /"local_port"[ \t]*:[ \t]*[0-9]+/)) {
        p1 = colon_int(line)
      }
      if (in_sec && p2 == "" && match(line, /"local_port"[ \t]*:[ \t]*[0-9]+/)) {
        p2 = colon_int(line)
      }
    }
    END { printf "%s|%s|%s\n", pid, p1, p2 }
  ' "$HEALTH_FILE" 2>/dev/null || true)
  IFS='|' read -r TARGET_PID PRIMARY_PORT SECONDARY_PORT <<< "${parsed:-||}"
}

detect_container_pid() {
  command -v docker >/dev/null 2>&1 || return 1
  command -v nsenter >/dev/null 2>&1 || return 1
  local cpid
  cpid=$(docker inspect -f '{{.State.Pid}}' "$CONTAINER_NAME" 2>/dev/null || true)
  if [[ "$cpid" =~ ^[1-9][0-9]*$ ]]; then
    echo "$cpid"
    return 0
  fi
  return 1
}

read_proc_netns() {
  local pid="${1:-}"
  [[ -n "$pid" ]] || return 0
  readlink "/proc/$pid/ns/net" 2>/dev/null || true
}

is_node_pid() {
  local pid="${1:-}"
  [[ "$pid" =~ ^[1-9][0-9]*$ ]] || return 1
  [[ -r "/proc/$pid/comm" ]] || return 1
  local comm
  comm=$(tr -d '[:space:]' < "/proc/$pid/comm" 2>/dev/null || true)
  [[ "$comm" == "node" || "$comm" == "nodejs" ]]
}

container_pid_matches_target() {
  local cpid="${1:-}"
  local tpid="${2:-}"
  [[ "$cpid" =~ ^[1-9][0-9]*$ ]] && [[ "$tpid" =~ ^[1-9][0-9]*$ ]] || return 1
  [[ -r "/proc/$cpid/status" ]] || return 1
  local nspid
  nspid=$(awk '/^NSpid:/ { print $NF; exit }' "/proc/$cpid/status" 2>/dev/null || true)
  [[ -n "$nspid" && "$nspid" == "$tpid" ]]
}

resolve_auto_target() {
  local cpid="" self_ns="" target_ns="" cont_ns=""
  cpid="$(detect_container_pid || true)"
  self_ns="$(read_proc_netns self)"
  EFFECTIVE_TARGET_PID=""

  if [[ -n "$cpid" ]] && { [[ -z "$TARGET_PID" ]] || container_pid_matches_target "$cpid" "$TARGET_PID" || ! is_node_pid "$TARGET_PID"; }; then
    cont_ns="$(read_proc_netns "$cpid")"
    if [[ -n "$self_ns" && -n "$cont_ns" && "$self_ns" == "$cont_ns" ]]; then
      MODE="host"
      EFFECTIVE_TARGET_PID="$cpid"
      SS_OUT="$(ss -H -tinp '( dport = :443 or dport = :2245 )' 2>/dev/null || true)"
    else
      MODE="container"
      SS_OUT="$(nsenter -t "$cpid" -n ss -H -tin '( dport = :443 or dport = :2245 )' 2>/dev/null || true)"
    fi
    return 0
  fi

  if is_node_pid "$TARGET_PID"; then
    target_ns="$(read_proc_netns "$TARGET_PID")"
    if [[ -n "$self_ns" && -n "$target_ns" && "$self_ns" != "$target_ns" ]]; then
      MODE="container"
      SS_OUT="$(nsenter -t "$TARGET_PID" -n ss -H -tin '( dport = :443 or dport = :2245 )' 2>/dev/null || true)"
    else
      MODE="host"
      EFFECTIVE_TARGET_PID="$TARGET_PID"
      SS_OUT="$(ss -H -tinp '( dport = :443 or dport = :2245 )' 2>/dev/null || true)"
    fi
    return 0
  fi

  MODE="host"
  EFFECTIVE_TARGET_PID=""
  SS_OUT="$(ss -H -tinp '( dport = :443 or dport = :2245 )' 2>/dev/null || true)"
}

read_proc_stat_line() {
  awk '/^cpu / { print $2, $3, $4, $5, $6, $7, $8, $9; exit }' /proc/stat 2>/dev/null || true
}

PREV_CPU_LINE="$(read_proc_stat_line)"
TICK=0
TARGET_PID=""
PRIMARY_PORT=""
SECONDARY_PORT=""

while (( STOP_REQUESTED == 0 )); do
  if (( TICK % 5 == 0 )); then
    read_health_meta
  fi

  TS_ISO="$(date -u +"%Y-%m-%dT%H:%M:%SZ" 2>/dev/null || date +"%Y-%m-%dT%H:%M:%S%z")"
  MODE="host"
  EFFECTIVE_TARGET_PID="$TARGET_PID"
  SS_OUT=""

  if [[ "$FORCE_MODE" == "container" ]]; then
    CPID="$(detect_container_pid || true)"
    if [[ -n "$CPID" ]]; then
      MODE="container"
      SS_OUT="$(nsenter -t "$CPID" -n ss -H -tin '( dport = :443 or dport = :2245 )' 2>/dev/null || true)"
    fi
  elif [[ "$FORCE_MODE" == "host" ]]; then
    MODE="host"
    SS_OUT="$(ss -H -tinp '( dport = :443 or dport = :2245 )' 2>/dev/null || ss -H -tin '( dport = :443 or dport = :2245 )' 2>/dev/null || true)"
  else
    resolve_auto_target
  fi

  if [[ -n "$SS_OUT" ]]; then
    printf '%s\n' "$SS_OUT" | awk \
      -v ts="$TS_ISO" \
      -v mode="$MODE" \
      -v target_pid="$EFFECTIVE_TARGET_PID" \
      -v p1="$PRIMARY_PORT" \
      -v p2="$SECONDARY_PORT" '
      function jstr(s) {
        gsub(/["\\]/, "", s)
        return "\"" s "\""
      }
      function extract_num(line, prefix,    val) {
        if (!match(line, prefix "[0-9]+(\\.[0-9]+)?")) return "null"
        val = substr(line, RSTART, RLENGTH)
        sub("^" prefix, "", val)
        return (val ~ /^[0-9]+(\.[0-9]+)?$/) ? val : "null"
      }
      function extract_lport(addr,    p) {
        if (index(addr, ":") == 0) return ""
        p = addr
        sub(/^.*:/, "", p)
        return (p ~ /^[0-9]+$/) ? p : ""
      }
      function reset_rec() {
        has_rec = 0; state = ""; recv_q = "null"; send_q = "null";
        local_addr = ""; peer_addr = ""; lport = ""; pid_val = "null"; proc_name = "";
        info_line = "";
      }
      function flush_rec(    matched, role, rtt_ms, rttvar_ms, rto_ms, cwnd, lastsnd_ms, lastrcv_ms, bytes_acked, bytes_received, retrans_str, retrans_cur, retrans_total, tmp, rarr, xarr) {
        if (!has_rec) return
        if (mode == "container") {
          matched = 1
        } else if (target_pid != "") {
          matched = (pid_val == target_pid) || (p1 != "" && lport == p1) || (p2 != "" && lport == p2)
        } else {
          matched = (proc_name == "node") || (p1 != "" && lport == p1) || (p2 != "" && lport == p2)
        }
        if (!matched) return

        role = "other"
        if (p1 != "" && lport == p1) role = "primary"
        else if (p2 != "" && lport == p2) role = "secondary"

        rtt_ms = "null"; rttvar_ms = "null"
        if (match(info_line, /rtt:[0-9.]+\/[0-9.]+/)) {
          tmp = substr(info_line, RSTART + 4, RLENGTH - 4)
          split(tmp, rarr, "/")
          rtt_ms = (rarr[1] ~ /^[0-9.]+$/) ? rarr[1] : "null"
          rttvar_ms = (rarr[2] ~ /^[0-9.]+$/) ? rarr[2] : "null"
        }
        rto_ms = extract_num(info_line, "rto:")
        cwnd = extract_num(info_line, "cwnd:")
        lastsnd_ms = extract_num(info_line, "lastsnd:")
        lastrcv_ms = extract_num(info_line, "lastrcv:")
        bytes_acked = extract_num(info_line, "bytes_acked:")
        bytes_received = extract_num(info_line, "bytes_received:")

        retrans_str = "null"; retrans_cur = 0; retrans_total = 0
        if (match(info_line, /retrans:[0-9]+\/[0-9]+/)) {
          tmp = substr(info_line, RSTART + 8, RLENGTH - 8)
          split(tmp, xarr, "/")
          retrans_cur = xarr[1] + 0
          retrans_total = xarr[2] + 0
          retrans_str = jstr(tmp)
        }

        printf "{\"ts\":%s,\"kind\":\"tcp\",\"mode\":%s,\"pid\":%s,\"role\":%s,\"state\":%s,\"recv_q\":%s,\"send_q\":%s,\"local\":%s,\"local_port\":%s,\"peer\":%s,\"rtt_ms\":%s,\"rttvar_ms\":%s,\"rto_ms\":%s,\"retrans\":%s,\"retrans_cur\":%d,\"retrans_total\":%d,\"cwnd\":%s,\"lastsnd_ms\":%s,\"lastrcv_ms\":%s,\"bytes_acked\":%s,\"bytes_received\":%s}\n",
          jstr(ts), jstr(mode), pid_val, jstr(role), jstr(state), recv_q, send_q,
          jstr(local_addr), (lport != "" ? lport : "null"), jstr(peer_addr),
          rtt_ms, rttvar_ms, rto_ms, retrans_str, retrans_cur, retrans_total, cwnd,
          lastsnd_ms, lastrcv_ms, bytes_acked, bytes_received
      }
      BEGIN { reset_rec() }
      /^[ \t]/ {
        if (has_rec) {
          info_line = info_line " " $0
        }
        next
      }
      NF >= 5 {
        flush_rec()
        reset_rec()
        has_rec = 1
        state = $1
        recv_q = ($2 ~ /^[0-9]+$/) ? $2 : "null"
        send_q = ($3 ~ /^[0-9]+$/) ? $3 : "null"
        local_addr = $4
        peer_addr = $5
        lport = extract_lport(local_addr)
        if (match($0, /users:\(\("[^"]+",pid=[0-9]+/)) {
          utmp = substr($0, RSTART, RLENGTH)
          sub(/^users:\(\("/, "", utmp)
          split(utmp, uarr, /",pid=/)
          proc_name = uarr[1]
          pid_val = uarr[2]
        }
        next
      }
      END { flush_rec() }
    ' >> "$OUT_FILE"
  fi

  if (( TICK % 10 == 0 )); then
    CUR_CPU_LINE="$(read_proc_stat_line)"
    LOADAVG_LINE="$(awk '{print $1, $2, $3}' /proc/loadavg 2>/dev/null || echo "null null null")"
    if [[ -n "$CUR_CPU_LINE" && -n "$PREV_CPU_LINE" ]]; then
      awk -v ts="$TS_ISO" -v prev="$PREV_CPU_LINE" -v cur="$CUR_CPU_LINE" -v loads="$LOADAVG_LINE" '
        BEGIN {
          split(prev, p, " ")
          split(cur, c, " ")
          split(loads, l, " ")
          pt = p[1]+p[2]+p[3]+p[4]+p[5]+p[6]+p[7]+p[8]
          ct = c[1]+c[2]+c[3]+c[4]+c[5]+c[6]+c[7]+c[8]
          dt = ct - pt
          didle = c[4] - p[4]
          diowait = c[5] - p[5]
          dsteal = c[8] - p[8]
          if (dt > 0) {
            iow = (diowait * 100.0) / dt
            stl = (dsteal * 100.0) / dt
            bsy = ((dt - didle - diowait) * 100.0) / dt
          } else {
            iow = 0; stl = 0; bsy = 0
          }
          printf "{\"ts\":\"%s\",\"kind\":\"host_sys\",\"load1\":%s,\"load5\":%s,\"load15\":%s,\"busy_pct\":%.2f,\"iowait_pct\":%.2f,\"steal_pct\":%.2f}\n",
            ts, l[1], l[2], l[3], bsy, iow, stl
        }
      ' >> "$OUT_FILE"
    fi
    PREV_CPU_LINE="$CUR_CPU_LINE"
  fi

  rotate_if_needed
  TICK=$((TICK + 1))
  sleep "$INTERVAL_SEC" || break
done
