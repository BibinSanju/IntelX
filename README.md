# 🚀 IntelX: The Ultimate Code Learning Platform

Welcome to **IntelX**, an intelligent, self-updating coding platform built to provide developers with a comprehensive environment to practice algorithms, system design, and theory. 

This project was built for the hackathon and features a fully decoupled frontend and backend, a live code execution engine, and an automated scraping pipeline that continuously imports questions from top competitive programming platforms.

---

## 🌐 Live Demo

You don't need to run this locally to experience it! The project is fully deployed in the cloud:
- **Frontend App**: [https://intelxf.vercel.app](https://intelxf.vercel.app) (Deployed on Vercel)
- **Backend API**: Deployed on Render
- **Code Executor Engine**: Custom Dockerized Engine deployed on Render
- **Database**: Supabase PostgreSQL

---

## ⭐ Highlighted Features (As Requested by Judges)

### 1. 📥 Universal Exporter (XML, CSV, TXT)
The judges requested an **XML Downloader**, so we built a robust Export engine. From the Export page, administrators can seamlessly download the entire database of programming questions in three different formats:
- **XML Download**: Fully structured XML tree of questions.
- **CSV Download**: Spreadsheet-ready data for analytics.
- **TXT Download**: Clean, readable text format.

### 2. 🤖 Automated Web Scrapers (LeetCode & CSES)
We built a robust, Python-based scraping pipeline that pulls real problems directly into our platform. 
- **CSES Scraper**: Dynamically crawls `cses.fi`, converts problem pages to structured Markdown, and submits them to the staged AI pipeline.
- **Company Tags Automation**: We dynamically fetch company tags (Google, Meta, Apple, etc.) and tag them to questions in our database so users can filter by company.
- **GitHub Actions Integration**: `.github/workflows/nightly_scraper.yml` queues fresh problems through the deployed backend every night.

### 3. 🧠 AI Theory Grader
Instead of just running code, our platform features an AI evaluation engine powered by **Llama 3** (via Groq). When users submit answers to system design or theory questions, the AI grades the answer based on a hidden scoring rubric and provides a score out of 100 with detailed feedback!

---

## 🏗️ Architecture & How It Works

- **Frontend**: Built with React, Vite, and TypeScript. It uses Axios to communicate with the backend and features a dynamic split-pane code editor.
- **Backend**: Built with Hono (a blazing fast web framework) and Node.js. It manages authentication, routing, and AI evaluation.
- **Database Layer**: We use **Prisma ORM** connecting to a **Supabase (PostgreSQL)** database. We heavily utilize Supabase's direct connection for our Python data seeders and connection pooling for our high-traffic backend.
- **Execution Engine**: We built a custom code execution server (`executor/server.js`) that runs inside a secured Linux Docker container to compile and run C++, Python, Java, and JavaScript safely.

---

## 💻 Running it Locally (For Judges)

If you'd like to test the repository on your local machine, the process is seamless.

### Prerequisites
- Node.js (v18+)
- Python 3.10+ (For scrapers)

### 1. Setup the Backend
```bash
cd backend
npm install
# Create a .env file with DATABASE_URL, DIRECT_URL and GROQ_API_KEY
# Optional model overrides: GROQ_MODEL=openai/gpt-oss-120b and SCREENSHOT_GROQ_MODEL=qwen/qwen3.8-27b
npx prisma generate
npx prisma db push
npm run dev
```
*(Backend runs on `http://localhost:3000`)*

#### Security configuration
| Variable | Service | Purpose |
| :--- | :--- | :--- |
| `JWT_SECRET` | backend | **Required in production.** Signs login tokens. |
| `CORS_ORIGINS` | backend | Comma-separated frontend origins allowed to call the API (defaults to the two Vercel URLs). |
| `FACULTY_SIGNUP_CODE` | backend | Invite code needed to register a faculty account. Without it, faculty signup is disabled. |
| `ENABLE_DEMO_ACCOUNTS` | backend | `true` creates the public demo logins (`faculty@intelx.edu` / `student@intelx.edu`). Never enable with real data. |
| `EXECUTOR_TOKEN` | backend + executor | Shared secret the backend sends to the code executor. **Required in production.** |
| `SCRAPER_API_TOKEN` or `INGEST_TOKEN` | backend + scrapers (GitHub secret) | Shared secret sent as `X-Scraper-Token` or `X-Ingest-Token`. Accepted only by `POST /api/ingest`; use at least 32 characters. Required for the nightly scraper. |

All API routes except `/login`, `/signup` and `/health` require `Authorization: Bearer <token>` (`POST /api/ingest` also accepts the scraper machine token); staging, export and question-bank routes require a FACULTY token.

### 2. Setup the Frontend
```bash
cd frontend
npm install
# Create a .env file with VITE_API_BASE=http://localhost:3000
npm run dev
```
*(Frontend runs on `http://localhost:5173`)*

### 3. Running the Scrapers Manually (Optional)
The scrapers run automatically via GitHub Actions in the cloud, but you can test them locally:
```bash
cd scraper
pip install -r requirements.txt
python cses_scraper.py
python seed_companies.py
```

### Question ingestion and LeetCode enrichment

The feeder accepts a remembered problem statement plus optional topic tags and hints. These are retained as source evidence and used during reconstruction.

All coding-problem scrapers now use one provider-isolated pipeline:

```text
Source HTML
  -> BeautifulSoup (scripts/styles removed; headings, lists, code and examples become Markdown)
  -> POST /api/ingest (no provider keys leave the backend)
  -> Groq (theory/programming routing for `auto` items, formal problem reconstruction, LeetCode matching, solution/test generation and repair)
  -> sandbox verification
  -> faculty staging queue
```

Groq is the only AI provider. The backend reads `GROQ_CREDENTIALS` (or the legacy `GROQ_API_KEY` / `GROQ_API_KEYS` settings), with `GROQ_MODEL` as the optional text-model override. Keys are read only by the backend and must not be exposed through Vite variables or scraper payloads.

A missing or failed Groq stage marks the question `FAILED_AI`. Older questions from previous pipeline versions may retain legacy statuses and data in `StagedQuestion.preprocessing`; the current pipeline makes no Google API calls.

### Rate-limited API key pools

The backend supports multiple authorized credentials without exposing them to Python scrapers or the browser. Store the pools as deployment secrets or environment variables—not in `keys.json` and never in Git:

```env
GROQ_CREDENTIALS=[{"apiKey":"groq-key-01","group":"personal-org-01"},{"apiKey":"groq-key-02","group":"personal-org-02"}]
```

Use one entry for each of your 20 keys. Set `group` to the actual quota owner: use the same group for multiple keys in one Groq organization, and distinct groups for your 20 separate personal organizations. The singular `GROQ_API_KEY` and `GROQ_API_KEYS` variables remain available for compatibility. Duplicate keys are removed. Logs and `/health` expose only key counts and irreversible short hashes, never credential values.

This deployment expects one personal Groq key from each of 20 independent personal organizations:

```env
GROQ_QUOTA_SCOPE=per-organization
```

The pool rotates across eligible credentials. A `429` cools the affected organization/model quota group and tries another eligible organization; credentials in the same group share one budget. Groq limits apply at the organization level, so multiple keys from one organization do not create extra quota.

A complete non-secret template is available in `backend/.env.example`.

The pool round-robins eligible credentials, disables invalid keys, honors `Retry-After`, applies bounded backoff, and limits concurrency. Usage reservations and cooldowns persist in PostgreSQL and are shared across backend processes and restarts. Token estimates are reconciled with provider-reported usage. Requests that exceed configured budgets are rejected instead of being retried indefinitely.

Groq limits vary by model and organization. Check the [Groq rate limits page](https://console.groq.com/docs/rate-limits) and your account's limits in Groq Console. The values below are adjustable local safety budgets, not guaranteed provider quotas:

```env
GROQ_RPM=27
GROQ_RPD=900
GROQ_TPM=7200
GROQ_TPD=180000
GROQ_CONCURRENCY=1

# Whisper has a separate model quota and pool profile
GROQ_AUDIO_RPM=18
GROQ_AUDIO_RPD=1800
GROQ_AUDIO_CONCURRENCY=1

GROQ_MAX_ATTEMPTS=20
PROVIDER_MAX_QUEUE_WAIT_MS=120000
PROVIDER_BASE_COOLDOWN_MS=2000
```

A value of `0` disables only that local budget dimension; upstream limits and `429` cooldown handling still apply. Quota accounting uses PostgreSQL so multiple backend processes share the same usage ledger.

```http
POST /api/ingest
Content-Type: application/json
```

```json
{
  "raw_text": "Given an array, return the indices of two values that add to a target.",
  "source": "Student Interview",
  "tags": ["array", "hash table"],
  "hints": ["The interviewer asked for O(n)", "Use extra space"],
  "source_url": null,
  "external_id": null,
  "source_metadata": { "company": "Example Co", "round": "Technical" }
}
```

During Groq processing the backend searches LeetCode through `https://leetcode.com/graphql`, using the search query produced during Groq's formal reconstruction. A separate model check must identify a candidate with at least 72% confidence before LeetCode evidence is accepted. For an accepted match, the pipeline retrieves official topic tags and hints plus up to three highest-voted per-question solution/discussion posts. Discussion text is truncated, code and links are removed, and the result is treated as untrusted reference material. Failure to reach LeetCode does not block the normal curation pipeline.

The GraphQL URL and timeout can be overridden with `LEETCODE_GRAPHQL_URL` and `LEETCODE_TIMEOUT_MS`.

The nightly feeder scrapes a rotating, source-balanced theory batch from InterviewBit, JavaTPoint/Tpoint Tech, and GeeksforGeeks. JavaTPoint's bounded registry uses the current `tpointtech.com` host and covers DBMS, SQL, Oracle, MongoDB, operating systems, computer networks, cyber security, cloud computing, machine learning, artificial intelligence, data science, HTML, CSS, JavaScript, React, Angular, web development, Android/mobile development, software testing, manual and automation testing, Selenium, TestNG, DevOps, Git, Docker, Kubernetes, Jenkins, Ansible, and Terraform. Topic MCQ pages are included where a dedicated JavaTpoint quiz URL exists; explanations and examples attached to a question are retained, but ordinary tutorial paragraphs are not converted into fake questions. GeeksforGeeks uses its current cloud interview page with the former URL retained as a fallback.

The larger catalog is rotated by day and provider. A normal batch starts with no more than the number of source pages needed for the requested limit (capped at 12 successful source batches). Each seed page may add at most two same-host, same-topic pages whose paths indicate interview questions, MCQs, quizzes, practice questions, tutorials, examples, exercises, or problems. Parsers retain only question-like material from those pages. This bounded discovery finds related question/example pages without turning the scraper into an unrestricted site crawler. If a provider host cannot be resolved, connected to, or returns an access-denied/rate-limit response, a per-run circuit breaker skips its remaining pages while the other providers continue. Each source failure is isolated, and historical alternative slugs are tried for topics such as networking, React, Angular, web development, mobile development, and QA. Visible source tags and explicitly labeled hints are carried into the ingestion payload; LeetCode keeps its separate official tags, hints, and discussion enrichment.

All theory sources use the same BeautifulSoup-to-Markdown and `/api/ingest` path, marked with `source_metadata.content_type=theory`; JavaTPoint interview and quiz records additionally carry `source_metadata.content_kind`. Groq produces a reference answer, expected concepts and keywords, and a 100-point rubric. Theory items skip LeetCode matching and Python sandboxing, undergo duplicate detection, enter faculty staging, and export as Moodle essay questions.

Faculty text and screenshot submissions are available from the faculty portal at `/faculty/submit`. Text is sent to `POST /api/ingest/text`; screenshots are sent to `POST /api/ingest/screenshots`. Both endpoints require a faculty JWT in `Authorization: Bearer <token>`. Screenshot requests use multipart files under `screenshots` and allow 1-3 genuine PNG, JPEG, or WebP images (Groq's vision model accepts at most three per request), with a 4 MB per-image and 8 MB combined limit. Optional screenshot fields are `title`, `notes`, `company`, `interview_round`, `tags`, `hints`, and `source_url`.

```bash
curl -X POST http://localhost:3000/api/ingest/screenshots \
  -H "Authorization: Bearer FACULTY_JWT" \
  -F "screenshots=@thread-1.png" \
  -F "screenshots=@thread-2.png" \
  -F "notes=Both screenshots belong to the same interview recollection" \
  -F "tags=graphs, shortest path"
```

Groq's vision model (`SCREENSHOT_GROQ_MODEL`, default `qwen/qwen3.8-27b`) reads the screenshots in upload order, removes common account-identity and interface text, combines overlapping fragments, and returns an anonymous technical transcript with visible tags and hints. The server hashes the ordered image bytes for duplicate protection, discards the uploaded image bytes after extraction, stores only the transcript and non-identifying audit metadata, and queues the existing Groq curation -> programming/theory branch -> deduplication -> faculty staging process.

The text endpoint accepts `description` (required), plus optional `title`, `notes`, `tags`, `hints`, `content_type` (`auto`, `programming`, or `theory`), `source_url`, `external_id`, `company`, and `interview_round`.

```bash
curl -X POST http://localhost:3000/api/ingest/text \
  -H "Authorization: Bearer FACULTY_JWT" \
  -H "Content-Type: application/json" \
  -d '{
    "title": "Shortest path interview question",
    "description": "The student was asked to find the shortest path in a weighted graph.",
    "tags": ["Graphs", "Shortest Path"],
    "hints": ["All edge weights were non-negative"],
    "content_type": "programming",
    "company": "Example Company",
    "interview_round": "Technical round 2"
  }'
```

The server normalizes the description, creates a stable `faculty-text:` fingerprint for exact duplicate protection, records the submitting faculty ID and non-sensitive context, and queues the same Groq -> programming/theory -> semantic deduplication -> staging pipeline used by every other source.

The scraper machine credential is `SCRAPER_API_TOKEN` in the repository-root `.env` (also available to local Python through `backend/.env`); `INGEST_TOKEN` is accepted as an alias. Set one of these as a GitHub Actions secret. The backend accepts the token only on `POST /api/ingest`, through `X-Scraper-Token` or `X-Ingest-Token`; it cannot authorize faculty or student routes. Scrapers disable redirects to prevent credential leaks, retry temporary gateway failures, attach stable idempotency IDs, and fail a batch visibly on authentication or delivery errors.

The persistent worker recovers queued jobs after restarts, defers jobs while all eligible Groq quota groups cool down, and caches completed Groq calls per question so retries do not repeat successful model work. Run coding and theory ingestion with `python scraper/nightly_feeder.py 10 8`, where the limits are LeetCode and total theory items. Run only theory ingestion with `python scraper/theory_scraper.py 8`.
