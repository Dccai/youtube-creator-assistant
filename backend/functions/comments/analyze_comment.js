import OpenAI from "openai";
import dotenv from "dotenv";
dotenv.config();

const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

/**
 * Analyzes a comment using LLM to determine tone, risk level, and automation recommendation
 * @param {Object} params - Analysis parameters
 * @param {string} params.commentText - The comment text to analyze
 * @param {string} [params.viewerName] - Name of the commenter
 * @param {string} [params.videoTitle] - Title of the video the comment is on
 * @returns {Promise<Object>} Analysis result with tone, risk, sentiment, and automation recommendation
 */
const analyzeComment = async ({ commentText, viewerName, videoTitle }) => {
	if (!commentText || typeof commentText !== "string" || !commentText.trim()) {
		throw new Error("commentText must be a non-empty string");
	}

	const cleanedComment = commentText.trim();

	const contextParts = [];
	if (viewerName) {
		contextParts.push(`Commenter: ${viewerName}`);
	}
	if (videoTitle) {
		contextParts.push(`Video: "${videoTitle}"`);
	}
	const context = contextParts.length > 0 ? contextParts.join("\n") : null;

	const prompt = `You are an AI assistant helping a YouTube creator analyze comments to determine if they should be automatically replied to or require manual review.

Analyze the following comment and provide a JSON response with:
1. **sentiment**: "positive", "negative", "neutral", or "question"
2. **tone**: A brief description of the comment's tone (e.g., "supportive", "critical", "sarcastic", "curious", "complaining", "enthusiastic", "neutral")
3. **risk_level**: "low", "medium", or "high"
   - "low": Safe, positive, or neutral comments suitable for automation
   - "medium": Questions, mild criticism, or comments that might need context
   - "high": Spam, harassment, controversial topics, strong negativity, or comments requiring nuanced response
4. **should_automate**: true or false - whether this comment is safe for automated replies
5. **reasoning**: A brief explanation (1-2 sentences) for the risk level and automation decision

Consider:
- Spam indicators (promotional links, repetitive content)
- Harassment or toxic language
- Controversial or sensitive topics
- Genuine questions that need thoughtful answers
- Positive engagement that can be safely automated
- Context from video title if provided

${context ? `\nContext:\n${context}\n` : ""}
Comment: "${cleanedComment}"

Respond with ONLY valid JSON in this format:
{
  "sentiment": "positive|negative|neutral|question",
  "tone": "brief tone description",
  "risk_level": "low|medium|high",
  "should_automate": true|false,
  "reasoning": "brief explanation"
}`;

	try {
		const model = process.env.OPENAI_CHAT_MODEL || process.env.OPENAI_MODEL || "gpt-3.5-turbo";
		console.log(`[analyze_comment] calling ${model} for comment analysis`);

		const response = await client.chat.completions.create({
			model,
			messages: [{ role: "user", content: prompt }],
			temperature: 0.3, // Lower temperature for more consistent classification
			response_format: { type: "json_object" },
		});

		const content = response.choices?.[0]?.message?.content || "";
		if (!content) {
			throw new Error("OpenAI returned empty response");
		}

		// Parse JSON response
		let parsed;
		try {
			parsed = JSON.parse(content);
		} catch (parseErr) {
			// Try to extract JSON from markdown code blocks
			const codeBlockMatch = content.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
			if (codeBlockMatch) {
				parsed = JSON.parse(codeBlockMatch[1].trim());
			} else {
				// Try to find JSON object in the text
				const firstBrace = content.indexOf("{");
				const lastBrace = content.lastIndexOf("}");
				if (firstBrace !== -1 && lastBrace > firstBrace) {
					parsed = JSON.parse(content.slice(firstBrace, lastBrace + 1));
				} else {
					throw new Error("Could not parse JSON from response");
				}
			}
		}

		// Validate and normalize response
		const sentiment = ["positive", "negative", "neutral", "question"].includes(parsed.sentiment)
			? parsed.sentiment
			: "neutral";

		const riskLevel = ["low", "medium", "high"].includes(parsed.risk_level)
			? parsed.risk_level
			: "medium"; // Default to medium if invalid

		const shouldAutomate =
			typeof parsed.should_automate === "boolean" ? parsed.should_automate : riskLevel === "low";

		const result = {
			sentiment,
			tone: typeof parsed.tone === "string" ? parsed.tone.trim() : "neutral",
			risk_level: riskLevel,
			should_automate: shouldAutomate,
			reasoning: typeof parsed.reasoning === "string" ? parsed.reasoning.trim() : "",
		};

		console.log(`[analyze_comment] analysis result:`, {
			sentiment: result.sentiment,
			risk: result.risk_level,
			automate: result.should_automate,
		});

		return result;
	} catch (err) {
		console.error("[analyze_comment] LLM analysis failed:", err?.message || err);
		// Fallback to safe defaults
		return {
			sentiment: "neutral",
			tone: "neutral",
			risk_level: "medium",
			should_automate: false,
			reasoning: "Analysis failed, defaulting to manual review for safety",
		};
	}
};

/**
 * Analyzes multiple comments in batch for efficiency
 * @param {Array<Object>} comments - Array of comment objects with id and text
 * @returns {Promise<Object>} Map of commentId -> analysis result
 */
const analyzeCommentsBatch = async (comments) => {
	if (!Array.isArray(comments) || comments.length === 0) {
		return {};
	}

	// Limit batch size to avoid token limits
	const MAX_BATCH_SIZE = 10;
	const batches = [];
	for (let i = 0; i < comments.length; i += MAX_BATCH_SIZE) {
		batches.push(comments.slice(i, i + MAX_BATCH_SIZE));
	}

	const results = {};

	for (const batch of batches) {
		const commentList = batch
			.map(
				(comment, idx) =>
					`${idx + 1}. commentId: ${comment.id || `comment-${idx}`}\n   text: "${(comment.text || "").trim()}"`
			)
			.join("\n\n");

		const prompt = `You are an AI assistant helping a YouTube creator analyze comments to determine if they should be automatically replied to or require manual review.

Analyze each comment below and provide a JSON response mapping each commentId to its analysis.

For each comment, provide:
- "sentiment": "positive", "negative", "neutral", or "question"
- "tone": Brief description of the comment's tone
- "risk_level": "low", "medium", or "high"
- "should_automate": true or false
- "reasoning": Brief explanation (1-2 sentences)

Consider spam, harassment, controversial topics, genuine questions, and positive engagement.

Comments:
${commentList}

Respond with ONLY valid JSON in this format:
{
  "commentId1": {
    "sentiment": "positive",
    "tone": "supportive",
    "risk_level": "low",
    "should_automate": true,
    "reasoning": "..."
  },
  "commentId2": {
    ...
  }
}`;

		try {
			const model = process.env.OPENAI_CHAT_MODEL || process.env.OPENAI_MODEL || "gpt-3.5-turbo";
			const response = await client.chat.completions.create({
				model,
				messages: [{ role: "user", content: prompt }],
				temperature: 0.3,
				response_format: { type: "json_object" },
			});

			const content = response.choices?.[0]?.message?.content || "";
			const parsed = JSON.parse(content);

			// Normalize each result
			for (const [commentId, analysis] of Object.entries(parsed)) {
				if (analysis && typeof analysis === "object") {
					const sentiment = ["positive", "negative", "neutral", "question"].includes(analysis.sentiment)
						? analysis.sentiment
						: "neutral";
					const riskLevel = ["low", "medium", "high"].includes(analysis.risk_level)
						? analysis.risk_level
						: "medium";
					const shouldAutomate =
						typeof analysis.should_automate === "boolean"
							? analysis.should_automate
							: riskLevel === "low";

					results[commentId] = {
						sentiment,
						tone: typeof analysis.tone === "string" ? analysis.tone.trim() : "neutral",
						risk_level: riskLevel,
						should_automate: shouldAutomate,
						reasoning: typeof analysis.reasoning === "string" ? analysis.reasoning.trim() : "",
					};
				}
			}
		} catch (err) {
			console.error(`[analyze_comment] Batch analysis failed for batch:`, err?.message || err);
			// Mark all comments in this batch as needing manual review
			for (const comment of batch) {
				const commentId = comment.id || `comment-${batch.indexOf(comment)}`;
				results[commentId] = {
					sentiment: "neutral",
					tone: "neutral",
					risk_level: "medium",
					should_automate: false,
					reasoning: "Batch analysis failed, defaulting to manual review",
				};
			}
		}
	}

	return results;
};

export { analyzeComment, analyzeCommentsBatch };

