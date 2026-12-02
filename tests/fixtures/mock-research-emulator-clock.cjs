"use strict";

// Test runner preload. Pin the mock analysis and persistence clocks only.
const mock = require("../../functions/mock-research-analysis");
if (mock.isMockResearchEnvironment(process.env)) {
  const persistence = require("../../functions/mock-research-firestore");
  const createAnalysis = mock.createMockResearchAnalysis;
  const createPersistence = persistence.createMockResearchPersistence;
  let time = Date.parse("2026-12-01T22:00:00Z");
  const now = () => time++;
  mock.createMockResearchAnalysis = options => createAnalysis({ ...options, now });
  persistence.createMockResearchPersistence = options => createPersistence({ ...options, now });
}
