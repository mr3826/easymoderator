# M01 AUTH-18 — auth performance baseline (disposable stack)

```
{
  "startedAt": "2026-12-11T10:16:38.587Z",
  "env": {
    "node": "v25.6.1",
    "platform": "win32",
    "pg": "16-alpine (docker-compose.test.yml)",
    "redis": "7-alpine (docker-compose.test.yml)",
    "git": "fb80a950f9600d3d2a38d8d26741558416826101",
    "bcryptjs": "3.0.3",
    "measured_at": "2026-12-11T10:17:01.367Z"
  },
  "results": {
    "bcryptjs_hash_rounds12": {
      "n": 10,
      "p50_ms": 362.4,
      "p95_ms": 463.96,
      "max_ms": 463.96
    },
    "bcryptjs_compare_rounds12": {
      "n": 10,
      "p50_ms": 341.25,
      "p95_ms": 417.06,
      "max_ms": 417.06
    },
    "signup": {
      "n": 20,
      "p50_ms": 418.34,
      "p95_ms": 678.56,
      "max_ms": 678.56
    },
    "signin": {
      "n": 50,
      "p50_ms": 33.47,
      "p95_ms": 44.84,
      "max_ms": 56.83
    },
    "refresh": {
      "n": 50,
      "p50_ms": 24.12,
      "p95_ms": 30.16,
      "max_ms": 32.94
    },
    "concurrent_10_signins": {
      "wall_ms": 164.93,
      "statuses": [
        200,
        200,
        200,
        200,
        200,
        200,
        200,
        200,
        200,
        200
      ],
      "event_loop_delay_ms": {
        "mean": 14.61,
        "p99": 23.63,
        "max": 23.63
      }
    },
    "middleware_cold_cache": {
      "n": 1,
      "p50_ms": 24.8
    },
    "middleware_warm_cache": {
      "n": 100,
      "p50_ms": 18.68,
      "p95_ms": 23.69,
      "max_ms": 27.76
    },
    "anonymous_401_baseline": {
      "n": 20,
      "p50_ms": 7.26,
      "p95_ms": 10.24,
      "max_ms": 10.24
    }
  }
}
```
