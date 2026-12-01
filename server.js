import crypto from 'node:crypto';
import fs from 'node:fs/promises';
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
const SCRIPT_NAME = 'UUIDLookup_Query';
const NAMES_FILE_PATH = path.join(__dirname, 'name.txt');

// Hardcoded credentials para sa login session
const HARDCODED_USERNAME = 'kharslee';
const HARDCODED_PASSWORD = '123456789';

const httpClient = axios.create({
  baseURL: BASE_URL,
  timeout: 12000,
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
app.use(express.urlencoded({ extended: true }));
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

function normalizeUuidList(extraPayload = {}, fallbackUuid) {
  const rawList = extraPayload.uuidList ?? extraPayload.uuids;

  if (Array.isArray(rawList) && rawList.length > 0) {
    return JSON.stringify(rawList.map(String));
  }

  if (typeof rawList === 'string' && rawList.trim().length > 0) {
    try {
      const parsed = JSON.parse(rawList);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return JSON.stringify(parsed.map(String));
      }
    } catch {
      return rawList;
    }
  }

  return JSON.stringify([fallbackUuid]);
}

function formatJsonLog(entry) {
  return JSON.stringify(entry, null, 2);
}

let nameCursor = 0;

async function loadNamesFromFile() {
  try {
    const raw = await fs.readFile(NAMES_FILE_PATH, 'utf8');
    return raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

async function pickNameFromFile(preferredName) {
  if (typeof preferredName === 'string' && preferredName.trim().length > 0) {
    return preferredName.trim();
  }

  const names = await loadNamesFromFile();
  if (names.length === 0) {
    return '';
  }

  const selected = names[nameCursor % names.length];
  nameCursor += 1;
  return selected;
}

function applyNameToResponse(apiResponse, nameToApply) {
  if (!nameToApply) {
    return apiResponse;
  }

  if (apiResponse && typeof apiResponse === 'object' && apiResponse.aliases?.alias && typeof apiResponse.aliases.alias === 'object') {
    return {
      ...apiResponse,
      aliases: {
        ...apiResponse.aliases,
        alias: {
          ...apiResponse.aliases.alias,
          name: nameToApply,
        },
      },
    };
  }

  if (apiResponse && typeof apiResponse === 'object') {
    return {
      ...apiResponse,
      name: nameToApply,
    };
  }

  return apiResponse;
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
      Accept: 'application/json, text/plain, */*',
      'Cache-Control': 'no-cache',
    },
  });

  return {
    status: response.status,
    data: response.data,
    cookieString: buildCookieString(response.headers),
  };
}

// Hakbang 2: Isang POST request sa /api/executeScript/read-only?script=UUIDLookup_Query
async function postUUIDLookupQuery(requestBody = {}, cookieString = '') {
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/plain, */*',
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
  lastStep: 'None',
  targetUrl: `${BASE_URL}/api/executeScript/read-only?script=${SCRIPT_NAME}`,
  script: SCRIPT_NAME,
  username: HARDCODED_USERNAME,
  password: HARDCODED_PASSWORD,
  lastGeneratedUuid: null,
  lastAssignedName: null,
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

async function runLoginThenPost(extraPayload = {}) {
  requestState.running = true;
  requestState.statusText = 'Logging In';
  requestState.lastStep = 'GET /api/login';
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
      requestState.lastResponseData = null;
      requestState.lastAssignedName = null;
      requestState.lastOutcome = 'FAILED';
      requestState.statusText = 'Login Failed';
      requestState.lastError = 'Hindi pumasok ang login credentials o nagbalik ng failure response.';
      return;
    }

    const newUuid = crypto.randomUUID();
    requestState.lastGeneratedUuid = newUuid;

    const {
      uuidList: _ignoredUuidList,
      uuids: _ignoredUuids,
      aliasName,
      name: payloadName,
      ...restPayload
    } = extraPayload;

    const postPayload = {
      ...restPayload,
      uuidList: normalizeUuidList(extraPayload, newUuid),
    };

    requestState.statusText = 'Posting Query';
    requestState.lastStep = `POST /api/executeScript/read-only?script=${SCRIPT_NAME}`;

    const cookieString = loginRes.cookieString || process.env.SESSION_COOKIE || '';
    const postRes = await postUUIDLookupQuery(postPayload, cookieString);
    const postOk = evaluateResult(postRes.data, postRes.status);

    const selectedName = postOk
      ? await pickNameFromFile(aliasName ?? payloadName)
      : '';
    const updatedResponse = postOk
      ? applyNameToResponse(postRes.data, selectedName)
      : postRes.data;

    requestState.lastStatusCode = postRes.status;
    requestState.lastResponseData = updatedResponse;
    requestState.lastAssignedName = selectedName || null;

    console.log(
      formatJsonLog({
        endpoint: `/api/executeScript/read-only?script=${SCRIPT_NAME}`,
        uuid: newUuid,
        assignedName: selectedName || null,
        status: postRes.status,
        response: updatedResponse,
      })
    );

    if (postOk) {
      requestState.totalSuccess += 1;
      requestState.lastOutcome = 'SUCCESS';
      requestState.statusText = 'Completed';
    } else {
      requestState.totalFailed += 1;
      requestState.lastOutcome = 'FAILED';
      requestState.statusText = 'Failed';
      requestState.lastError = 'Nag-fail ang POST request sa UUIDLookup_Query.';
    }
  } catch (err) {
    requestState.totalFailed += 1;
    requestState.lastStatusCode = err.response?.status || null;
    requestState.lastResponseData = err.response?.data ?? null;
    requestState.lastAssignedName = null;
    requestState.lastOutcome = 'ERROR';
    requestState.lastError = err.message;
    requestState.statusText = 'Error';

    console.error(
      formatJsonLog({
        endpoint: `/api/executeScript/read-only?script=${SCRIPT_NAME}`,
        uuid: requestState.lastGeneratedUuid,
        status: err.response?.status || null,
        error: err.message,
        response: err.response?.data ?? null,
      })
    );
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

  const extraPayload = req.body?.payload && typeof req.body.payload === 'object'
    ? req.body.payload
    : {};

  await runLoginThenPost(extraPayload);

  return res.json({
    ok: requestState.lastOutcome === 'SUCCESS',
    message: 'Tapos na ang login at single POST request.',
    uuid: requestState.lastGeneratedUuid,
    assignedName: requestState.lastAssignedName,
    statusCode: requestState.lastStatusCode,
    apiResponse: requestState.lastResponseData,
    state: requestState,
  });
});

app.get('/api/status', (req, res) => {
  res.json({
    ...requestState,
    apiResponse: requestState.lastResponseData,
  });
});

app.listen(PORT, () => {
  console.log(
    formatJsonLog({
      event: 'server_started',
      port: PORT,
      targetUrl: requestState.targetUrl,
    })
  );
});
