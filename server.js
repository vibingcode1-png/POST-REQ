import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import axios from 'axios';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 3000;
const BASE_URL = 'https://vision.hmwsinc.com:4200';
const SCRIPT_NAME = 'UUDLookup_Query';

const HARDCODED_USERNAME = 'kharslee';
const HARDCODED_PASSWORD = '123456789';

const httpClient = axios.create({
  baseURL: BASE_URL,
  timeout: 10000,
  httpAgent: new http.Agent({ keepAlive: true, maxSockets: 10 }),
  httpsAgent: new https.Agent({
    keepAlive: true,
    maxSockets: 10,
    rejectUnauthorized: process.env.ALLOW_SELF_SIGNED === 'true' ? false : true,
  }),
  headers: {
    Accept: 'application/json, text/plain, */*',
    'X-Requested-With': 'XMLHttpRequest',
  },
});

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

function buildCookieString(responseHeaders) {
  const setCookieList = responseHeaders?.['set-cookie'];
  if (!Array.isArray(setCookieList) || setCookieList.length === 0) {
    return '';
  }

  return setCookieList
    .map((cookieEntry) => cookieEntry.split(';')[0]?.trim())
    .filter(Boolean)
    .join('; ');
}

function evaluateResult(payload, httpStatus) {
  if (httpStatus < 200 || httpStatus >= 300) {
    return false;
  }

  if (typeof payload === 'boolean') {
    return payload;
  }

  if (typeof payload === 'string') {
    const normalized = payload.toLowerCase();
    const hasFailureWord = [
      'invalid',
      'fail',
      'failed',
      'incorrect',
      'error',
      'unauthorized',
      'denied',
    ].some((word) => normalized.includes(word));

    if (hasFailureWord) {
      return false;
    }
  }

  if (payload && typeof payload === 'object') {
    if (
      payload.success === false ||
      payload.ok === false ||
      payload.authenticated === false ||
      payload.loggedIn === false ||
      Boolean(payload.error)
    ) {
      return false;
    }
  }

  return true;
}

// Hakbang 1: Login gamit ang hardcoded credentials
async function requestLogin(username, password) {
  const response = await httpClient.get('/api/login', {
    params: {
      user: username,
      pass: password,
      _t: Date.now(),
    },
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'Cache-Control': 'no-cache',
    },
  });

  return {
    status: response.status,
    data: response.data,
    cookieString: buildCookieString(response.headers),
  };
}

// Hakbang 2: Isang POST request sa /api/executeScript/read-only?script=UUDLookup_Query
async function postUUDLookupQuery(requestBody = {}, cookieString = '') {
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'Cache-Control': 'no-cache',
    ...(cookieString ? { Cookie: cookieString } : {}),
  };

  const response = await httpClient.post(
    '/api/executeScript/read-only',
    requestBody,
    {
      params: {
        script: SCRIPT_NAME,
      },
      headers,
    }
  );

  return {
    status: response.status,
    data: response.data,
  };
}

const requestState = {
  running: false,
  statusText: 'Idle',
  targetUrl: `${BASE_URL}/api/executeScript/read-only?script=${SCRIPT_NAME}`,
  script: SCRIPT_NAME,
  username: HARDCODED_USERNAME,
  password: HARDCODED_PASSWORD,
  totalAttempts: 0,
  totalSuccess: 0,
  totalFailed: 0,
  lastStatusCode: null,
  lastOutcome: '--',
  lastResponseData: null,
  startedAt: null,
  finishedAt: null,
  lastError: null,
};

async function runLoginThenPost(payload) {
  requestState.running = true;
  requestState.statusText = 'Logging In';
  requestState.startedAt = new Date().toISOString();
  requestState.finishedAt = null;
  requestState.lastError = null;
  requestState.totalAttempts += 1;

  try {
    const loginRes = await requestLogin(HARDCODED_USERNAME, HARDCODED_PASSWORD);
    const loginOk = evaluateResult(loginRes.data, loginRes.status);

    if (!loginOk) {
      requestState.totalFailed += 1;
      requestState.lastStatusCode = loginRes.status;
      requestState.lastResponseData = loginRes.data;
      requestState.lastOutcome = 'FAILED';
      requestState.statusText = 'Login Failed';
      return;
    }

    requestState.statusText = 'Posting Query';
    const cookieString = loginRes.cookieString || process.env.SESSION_COOKIE || '';
    const postRes = await postUUDLookupQuery(payload, cookieString);
    const postOk = evaluateResult(postRes.data, postRes.status);

    requestState.lastStatusCode = postRes.status;
    requestState.lastResponseData = postRes.data;

    if (postOk) {
      requestState.totalSuccess += 1;
      requestState.lastOutcome = 'SUCCESS';
      requestState.statusText = 'Completed';
    } else {
      requestState.totalFailed += 1;
      requestState.lastOutcome = 'FAILED';
      requestState.statusText = 'Failed';
    }
  } catch (err) {
    requestState.totalFailed += 1;
    requestState.lastStatusCode = err.response?.status || null;
    requestState.lastResponseData = err.response?.data || null;
    requestState.lastOutcome = 'ERROR';
    requestState.lastError = err.message;
    requestState.statusText = 'Error';
  } finally {
    requestState.running = false;
    requestState.finishedAt = new Date().toISOString();
  }
}

app.post('/api/send-once', async (req, res) => {
  if (requestState.running) {
    return res.status(409).json({
      ok: false,
      error: 'May kasalukuyang request na pinoproseso.',
      state: requestState,
    });
  }

  const payload = req.body?.payload ?? {};
  await runLoginThenPost(payload);

  return res.json({
    ok: requestState.lastOutcome === 'SUCCESS',
    message: 'Tapos na ang login at single POST request.',
    state: requestState,
  });
});

app.get('/api/status', (req, res) => {
  res.json({ ...requestState });
});

app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT} -> target: ${requestState.targetUrl}`);
});
