import { test, expect, type APIRequestContext, type Page, type TestInfo } from '@playwright/test';

// The backend requires a JWT. CI starts it with ENABLE_DEMO_ACCOUNTS=true; override for other envs.
const FACULTY_LOGIN = process.env.E2E_FACULTY_EMAIL || 'faculty@intelx.edu';
const FACULTY_PASSWORD = process.env.E2E_FACULTY_PASSWORD || 'Faculty@123';
const STUDENT_LOGIN = process.env.E2E_STUDENT_EMAIL || 'student@intelx.edu';
const STUDENT_PASSWORD = process.env.E2E_STUDENT_PASSWORD || 'Student@123';

async function login(request: APIRequestContext, apiUrl: string, email: string, password: string) {
  const res = await request.post(`${apiUrl}/login`, { data: { email, password } });
  expect(res.ok(), `login failed for ${email}`).toBeTruthy();
  return (await res.json()) as { token: string; user: unknown };
}

async function useSession(page: Page, frontendUrl: string, session: { token: string; user: unknown }) {
  await page.goto(`${frontendUrl}/login`);
  await page.evaluate(({ token, user }) => {
    localStorage.setItem('token', token);
    localStorage.setItem('user', JSON.stringify(user));
  }, session);
}

async function attachPipelineDiagnostics(request: APIRequestContext, apiUrl: string, questionId: string,
  finalStatus: string, testInfo: TestInfo) {
  const diagnostics: Record<string, unknown> = {
    questionId,
    finalStatus,
    capturedAt: new Date().toISOString(),
  };
  try {
    const response = await request.get(`${apiUrl}/health`);
    diagnostics.healthHttpStatus = response.status();
    if (response.ok()) {
      const body = await response.json();
      // The health endpoint exposes aggregate pool counts and configured limits,
      // never provider credentials. Keep only those useful fields in the artifact.
      diagnostics.providerPools = body.providerPools;
      diagnostics.backendHealth = body.status;
    }
  } catch (error) {
    diagnostics.healthCheckError = error instanceof Error ? error.name : 'unknown';
  }
  try {
    const response = await request.get(`${apiUrl}/api/status/${questionId}`);
    diagnostics.statusHttpStatus = response.status();
    if (response.ok()) {
      const body = await response.json();
      diagnostics.pipelineStatus = body.status;
      diagnostics.sandboxVerdict = body.data?.sandboxVerdict;
    }
  } catch (error) {
    diagnostics.statusCheckError = error instanceof Error ? error.name : 'unknown';
  }
  await testInfo.attach('pipeline-diagnostics.json', {
    body: Buffer.from(JSON.stringify(diagnostics, null, 2)),
    contentType: 'application/json',
  });
}

test.describe('End-to-End Question Curation, Sandbox & Moodle XML Pipeline', () => {
  // Free-tier token pacing can intentionally spread the multi-stage Groq work
  // across several minute windows instead of triggering 429 responses.
  test.setTimeout(600000);
  // A retry would re-ingest a near-identical question that deduplication correctly
  // flags as DUPLICATE_FOUND, hiding the first attempt's real failure. Fail once, clearly.
  test.describe.configure({ retries: 0 });

  test('faculty can submit a text description from the evidence intake page', async ({ page, baseURL }) => {
    const frontendUrl = baseURL || 'http://localhost:5173';
    await page.route('**/api/ingest/text', route => route.fulfill({
      status: 202,
      contentType: 'application/json',
      body: JSON.stringify({ success: true, questionId: 'faculty-text-e2e', status: 'PENDING_AI' }),
    }));
    await useSession(page, frontendUrl, {
      token: 'faculty-e2e-token',
      user: { id: 'faculty-e2e', username: 'Faculty E2E', role: 'FACULTY' },
    });
    await page.goto(`${frontendUrl}/faculty/submit`);
    await page.getByLabel(/Description/).fill('The interviewer asked for the shortest path through a graph with non-negative edge weights.');
    await page.getByLabel(/Topic tags/).fill('graphs, shortest path');
    await page.getByLabel(/Hints/).fill('Use Dijkstra\nTrack visited nodes');
    await page.getByRole('button', { name: /Submit for curation/ }).click();
    await expect(page.getByRole('heading', { name: /Question queued for review/ })).toBeVisible();
    await expect(page.getByText('faculty-text-e2e')).toBeVisible();
  });

  test('faculty can upload screenshots with tags and hints', async ({ page, baseURL }) => {
    const frontendUrl = baseURL || 'http://localhost:5173';
    let observedAuth = '';
    let observedPayload = '';
    await page.route('**/api/ingest/screenshots', async route => {
      observedAuth = route.request().headers().authorization || '';
      observedPayload = route.request().postData() || '';
      await route.fulfill({
        status: 202,
        contentType: 'application/json',
        body: JSON.stringify({ success: true, questionId: 'faculty-image-e2e', status: 'PENDING_AI' }),
      });
    });
    await useSession(page, frontendUrl, {
      token: 'faculty-e2e-token',
      user: { id: 'faculty-e2e', username: 'Faculty E2E', role: 'FACULTY' },
    });
    await page.goto(`${frontendUrl}/faculty/submit`);
    await page.getByRole('tab', { name: /Screenshots/ }).click();
    await page.getByLabel(/Question title/).fill('Shortest path screenshot');
    await page.getByLabel(/Topic tags/).fill('graphs, shortest path');
    await page.getByLabel(/Hints/).fill('Non-negative weights');
    await page.locator('input[type="file"]').setInputFiles({
      name: 'question.png',
      mimeType: 'image/png',
      buffer: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1]),
    });
    await page.getByRole('button', { name: /Submit for curation/ }).click();
    await expect(page.getByRole('heading', { name: /Question queued for review/ })).toBeVisible();
    expect(observedAuth).toBe('Bearer faculty-e2e-token');
    expect(observedPayload).toContain('screenshots');
    expect(observedPayload).toContain('graphs, shortest path');
    expect(observedPayload).toContain('Non-negative weights');
  });

  test('should ingest prompt, verify 10/10 in sandbox, stage in UI, and export Moodle XML', async ({ page, request, baseURL }, testInfo) => {
    const apiUrl = process.env.VITE_API_BASE || 'http://localhost:3000';
    const frontendUrl = baseURL || 'http://localhost:5173';

    const faculty = await login(request, apiUrl, FACULTY_LOGIN, FACULTY_PASSWORD);
    const authHeaders = { Authorization: `Bearer ${faculty.token}` };

    console.log('--- Step 1: Ingesting Raw Interview Question ---');
    const runId = Date.now();
    const rawQuestionText = `Interview Problem ${runId}: Given an array of integers representing stock prices on consecutive days, calculate the maximum profit you can achieve with at most two transactions. You cannot engage in multiple transactions simultaneously. Return the maximum profit as an integer.`;

    const ingestResponse = await request.post(`${apiUrl}/api/ingest`, {
      data: { raw_text: rawQuestionText, source: `Playwright_E2E_${runId}` },
      headers: authHeaders
    });

    expect(ingestResponse.ok()).toBeTruthy();
    const data = await ingestResponse.json();
    const questionId = data.questionId;
    expect(questionId).toBeDefined();

    console.log(`--- Step 2: Polling for Curation & Sandbox 10/10 Verification (ID: ${questionId}) ---`);
    // Wait up to 8 minutes for Groq curation, test-case synthesis and sandbox execution.
    // Terminal failure states never become STAGED, so stop at once and report why.
    const pollDeadline = Date.now() + 480000;
    let finalStatus = 'PENDING_AI';
    let lastVerdict = 'Processing...';
    while (Date.now() < pollDeadline) {
      const statusRes = await request.get(`${apiUrl}/api/status/${questionId}`, { headers: authHeaders });
      if (statusRes.ok()) {
        const statusData = await statusRes.json();
        finalStatus = statusData.status;
        const verdict = statusData.data?.sandboxVerdict || 'Processing...';
        lastVerdict = verdict;
        console.log(`[E2E Poll] Status: ${finalStatus} | Verdict: ${verdict}`);
        if (finalStatus === 'STAGED') break;
        if (finalStatus?.startsWith('FAILED_') || finalStatus === 'DUPLICATE_FOUND') {
          await attachPipelineDiagnostics(request, apiUrl, questionId, finalStatus, testInfo);
          throw new Error(`Pipeline ended in ${finalStatus}: ${verdict}. See pipeline-diagnostics.json for backend and provider-pool state.`);
        }
      }
      await new Promise(resolve => setTimeout(resolve, 4000));
    }
    if (finalStatus !== 'STAGED') {
      await attachPipelineDiagnostics(request, apiUrl, questionId, finalStatus, testInfo);
    }
    expect(finalStatus, `Question did not reach STAGED within 8 minutes (last verdict: ${lastVerdict}). See pipeline-diagnostics.json for backend and provider-pool state.`).toBe('STAGED');

    console.log('--- Step 3: Verifying Faculty Staging Dashboard UI ---');
    await useSession(page, frontendUrl, faculty);
    await page.goto(`${frontendUrl}/staging`);
    await expect(page).toHaveTitle(/frontend|IntelX/i);

    // Fetch from the page context so this check exercises browser CORS.
    // Surface an API/CORS regression directly instead of timing out on a missing card.
    const stagingApiResult = await page.evaluate(async ({ url, token }) => {
      try {
        const response = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
        return { ok: response.ok, status: response.status };
      } catch (error) {
        return { ok: false, status: 0, error: String(error) };
      }
    }, { url: `${apiUrl}/api/staged`, token: faculty.token });
    expect(stagingApiResult).toMatchObject({ ok: true, status: 200 });
    await expect(page.locator('.error-banner')).toHaveCount(0);

    const newQuestionCard = page.locator(`.staged-card[data-id="${questionId}"]`);
    await expect(newQuestionCard).toBeVisible({ timeout: 15000 });
    await expect(newQuestionCard).toContainText('STAGED');
    await expect(newQuestionCard).toContainText('Playwright_E2E');

    console.log('--- Step 4: Testing Side-by-Side Testcase Inspector Modal ---');
    const inspectBtn = newQuestionCard.getByRole('button', { name: /Inspect/ });
    await expect(inspectBtn).toBeVisible();
    await inspectBtn.click();

    const inspectorModal = page.locator('.inspector-modal-card');
    await expect(inspectorModal).toBeVisible();
    await expect(inspectorModal).toContainText('10 Standard I/O Test Cases');

    // Close inspector
    await inspectorModal.locator('.close-btn').click();
    await expect(inspectorModal).not.toBeVisible();

    console.log('--- Step 5: Testing Moodle CodeRunner XML Export ---');
    // Test XML export endpoint directly for schema assertion
    const exportResponse = await request.post(`${apiUrl}/api/staged/export-xml`, {
      data: { questionIds: [questionId] },
      headers: authHeaders
    });
    expect(exportResponse.ok()).toBeTruthy();
    const xmlContent = await exportResponse.text();

    expect(xmlContent).toContain('<?xml version="1.0" encoding="UTF-8"?>');
    expect(xmlContent).toContain('<quiz>');
    expect(xmlContent).toContain('</quiz>');
    expect(xmlContent).toContain('<question type="coderunner">');
    expect(xmlContent).toContain('<question type="category">');
    expect(xmlContent).toContain('$course$/top/');
    expect(xmlContent).toContain('<coderunnertype>python3</coderunnertype>');

    console.log('--- Step 6: Verifying Student Public Intake Page ---');
    const student = await login(request, apiUrl, STUDENT_LOGIN, STUDENT_PASSWORD);
    await useSession(page, frontendUrl, student);
    await page.goto(`${frontendUrl}/submit-prompt`);
    await expect(page.locator('h1')).toContainText(/Submit Placement Question/i);
    await expect(page.locator('textarea[required]')).toBeVisible();

    console.log('🎉 Full End-to-End Pipeline & CI Quality Gate Passed Successfully!');
  });
});
