import os
import sys
import time
import requests
import json
from dotenv import load_dotenv
from content_normalizer import html_to_markdown
from theory_scraper import fetch_theory_questions
from feeder_client import submit_payload, validate_feeder

# Load env variables from backend
env_path = os.path.join(os.path.dirname(__file__), '..', 'backend', '.env')
load_dotenv(env_path)

API_BASE = os.getenv('FEEDER_API_URL', 'http://localhost:3000')

def clean_html(raw_html: str) -> str:
    """Normalize page HTML into structured Markdown for prompt ingestion."""
    return html_to_markdown(raw_html)

def fetch_leetcode_recent_questions(limit=10):
    """Fetches recent interview problems from LeetCode public GraphQL."""
    url = "https://leetcode.com/graphql"
    headers = {
        "Content-Type": "application/json",
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)"
    }
    
    list_query = """
    query problemsetQuestionList($categorySlug: String, $limit: Int, $skip: Int, $filters: QuestionListFilterInput) {
      problemsetQuestionList: questionList(
        categorySlug: $categorySlug
        limit: $limit
        skip: $skip
        filters: $filters
      ) {
        questions: data {
          frontendQuestionId: questionFrontendId
          paidOnly: isPaidOnly
          title
          titleSlug
          difficulty
          topicTags { name }
        }
      }
    }
    """
    
    detail_query = """
    query questionData($titleSlug: String!) {
      question(titleSlug: $titleSlug) {
        questionFrontendId
        title
        titleSlug
        content
        difficulty
        hints
        topicTags { name slug }
      }
    }
    """
    
    print(f"📡 Fetching latest {limit} questions from LeetCode...")
    try:
        res = requests.post(url, json={"query": list_query, "variables": {"categorySlug": "", "skip": 0, "limit": limit, "filters": {}}}, headers=headers, timeout=10)
        if res.status_code != 200:
            print(f"❌ Failed to fetch question list: HTTP {res.status_code}")
            return []
        
        raw_list = res.json().get("data", {}).get("problemsetQuestionList", {}).get("questions", [])
        questions = []
        
        for q in raw_list:
            if q.get("paidOnly"):
                continue
            slug = q.get("titleSlug")
            det_res = requests.post(url, json={"query": detail_query, "variables": {"titleSlug": slug}}, headers=headers, timeout=10)
            if det_res.status_code == 200:
                details = det_res.json().get("data", {}).get("question", {}) or {}
                content = details.get("content", "")
                plain_desc = clean_html(content)
                detail_tags = [t.get("name") for t in details.get("topicTags", []) if t.get("name")]
                questions.append({
                    "title": q.get("title"),
                    "title_slug": slug,
                    "external_id": details.get("questionFrontendId") or q.get("frontendQuestionId"),
                    "difficulty": q.get("difficulty"),
                    "tags": detail_tags or [t["name"] for t in q.get("topicTags", [])],
                    "hints": details.get("hints", []),
                    "source_url": f"https://leetcode.com/problems/{slug}/",
                    "raw_text": f"Problem Title: {q.get('title')}\nDifficulty: {q.get('difficulty')}\n\nDescription:\n{plain_desc}",
                    "source": "LeetCode",
                    "source_metadata": {
                        "provider": "leetcode",
                        "content_type": "programming",
                        "titleSlug": slug,
                        "difficulty": q.get("difficulty"),
                    },
                })
            time.sleep(0.5)
            
        return questions
    except Exception as e:
        print(f"❌ Error scraping LeetCode: {e}")
        return []

def ingest_to_pipeline(question_data, failures=None):
    """Sends a question to the backend ingestion endpoint."""
    url = f"{API_BASE}/api/ingest"
    payload = {
        "raw_text": question_data["raw_text"],
        "source": question_data.get("source", "Nightly_Scraper"),
        "tags": question_data.get("tags", []),
        "hints": question_data.get("hints", []),
        "source_url": question_data.get("source_url"),
        "external_id": (
            question_data.get("external_id")
            if str(question_data.get("external_id", "")).startswith(("leetcode:", "theory:"))
            else f"leetcode:{question_data.get('external_id')}" if question_data.get("external_id") else None
        ),
        "source_metadata": question_data.get("source_metadata") or {
            "provider": "leetcode",
            "content_type": "programming",
            "titleSlug": question_data.get("title_slug"),
            "difficulty": question_data.get("difficulty")
        },
    }
    try:
        res = submit_payload(API_BASE, payload)
        if res.status_code in [200, 201, 202]:
            data = res.json()
            print(f"✅ Queued '{question_data['title']}' -> StagedQuestion ID: {data.get('questionId')}")
            return True
        else:
            detail = f"{question_data.get('source', 'unknown source')} / {question_data.get('title', 'untitled')}: HTTP {res.status_code}"
            print(f"Ingestion failed: {detail}")
            if failures is not None:
                failures.append(detail)
            return False
    except requests.exceptions.RequestException as exc:
        detail = f"{question_data.get('source', 'unknown source')} / {question_data.get('title', 'untitled')}: network error ({type(exc).__name__})"
        print(f"⚠️ Feeder submission failed: {detail}")
        if failures is not None:
            failures.append(detail)
        return False

def run_nightly_feeder(limit=5, theory_limit=8):
    print("🌙 --- Starting Nightly Problem Feeder Scraper ---")
    try:
        validate_feeder(API_BASE)
        print("🔐 Feeder health and scraper authentication preflight passed.")
    except requests.exceptions.RequestException as exc:
        raise RuntimeError(f'Feeder preflight could not reach the configured backend ({type(exc).__name__}).') from exc
    except (ValueError, RuntimeError) as exc:
        raise RuntimeError(f'Feeder preflight failed: {exc}') from exc

    coding_questions = fetch_leetcode_recent_questions(limit=limit)
    theory_questions = fetch_theory_questions(limit=theory_limit)
    questions = [*coding_questions, *theory_questions]
    print(
        f"📊 Found {len(coding_questions)} coding and {len(theory_questions)} theory questions."
    )
    
    success_count = 0
    failures = []
    for q in questions:
        if ingest_to_pipeline(q, failures):
            success_count += 1
            
    print(f"🏁 Nightly Feeder Run Complete: {success_count}/{len(questions)} accepted for background processing.")
    if success_count != len(questions) or not questions:
        failed_sources = ', '.join(sorted({item.split(' / ', 1)[0] for item in failures})) or 'none (no source questions returned)'
        sample_failures = '; '.join(failures[:5])
        raise RuntimeError(
            f'Feeder batch incomplete: accepted {success_count}/{len(questions)}; '
            f'failed sources: {failed_sources}. '
            f'Failure details: {sample_failures or "No questions were returned by the sources."}'
        )

if __name__ == "__main__":
    limit_arg = int(sys.argv[1]) if len(sys.argv) > 1 else 5
    theory_limit_arg = int(sys.argv[2]) if len(sys.argv) > 2 else 8
    run_nightly_feeder(limit=limit_arg, theory_limit=theory_limit_arg)
