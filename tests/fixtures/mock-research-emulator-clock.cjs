"use strict";

// Test runner preload. Pin only the mock service clocks.
const mock = require("../../functions/mock-research-analysis");
if (mock.isMockResearchEnvironment(process.env)) {
  const persistence = require("../../functions/mock-research-firestore");
  const completion = require("../../functions/mock-completed-games");
  const createReview = completion.createMockCompletedGames;
  const createAnalysis = mock.createMockResearchAnalysis;
  const createPersistence = persistence.createMockResearchPersistence;
  let time = Date.parse("2026-12-01T22:00:00Z");
  const now = () => time++;
  completion.createMockCompletedGames = options => {
    const run = createReview({ ...options, now });
    return request => {
      time = Math.max(time, Date.parse("2026-12-02T03:00:00Z"));
      return run(request);
    };
  };
  mock.createMockResearchAnalysis = options => createAnalysis({ ...options, now });
  persistence.createMockResearchPersistence = options => createPersistence({ ...options, now });
}
