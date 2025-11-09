import { respondToComments } from "./respond_to_comments.js";
import OpenAI from "openai";
import dotenv from "dotenv";
dotenv.config();

const openaiClient = process.env.OPENAI_API_KEY ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY }) : null;

/**
 * Generate a comment reply using OpenAI (for auto-reply functionality)
 */
const generateReplyWithOpenAI = async ({ commentText, tone, viewerName, videoTitle }) => {
	if (!openaiClient) {
		throw new Error("OPENAI_API_KEY is required for auto-reply");
	}

	const sanitize = (value = "") => value.replace(/\s+/g, " ").trim();
	const cleanedComment = sanitize(commentText);
	if (!cleanedComment) {
		throw new Error("commentText must be provided");
	}

	const viewer = viewerName ? `from ${viewerName}` : "";
	const videoContext = videoTitle ? `Focus on the context of the video titled "${videoTitle}".` : "";
	const normalizedTone = ["Friendly", "Professional", "Comedic", "Sarcastic"].includes(tone) ? tone : "Friendly";

	const prompt = [
		"You are an assistant helping a YouTube creator craft replies to comments.",
		"Respond in under 80 words, keep the requested tone, and stay positive.",
		"Do not add markdown, hashtags, or links unless asked.",
		videoContext,
		`Tone: ${normalizedTone}.`,
		`Comment ${viewer}: "${cleanedComment}"`,
		"Provide only the reply text.",
	]
		.filter(Boolean)
		.join("\n");

	try {
		const model = process.env.OPENAI_CHAT_MODEL || process.env.OPENAI_MODEL || "gpt-3.5-turbo";
		const response = await openaiClient.chat.completions.create({
			model,
			messages: [{ role: "user", content: prompt }],
			temperature: 0.7,
			max_tokens: 100,
		});

		const text = response.choices?.[0]?.message?.content?.trim();
		if (!text) {
			throw new Error("OpenAI returned an empty reply");
		}
		return text;
	} catch (err) {
		const message = err?.message || "Failed to generate reply";
		throw new Error(message);
	}
};

/**
 * Automatically replies to comments that are safe for automation
 * Criteria: low risk AND positive sentiment (NOT should_automate - stricter criteria)
 * Also excludes comments made by the creator themselves
 * @param {Array<Object>} comments - Array of comments with analysis data
 * @param {Object} tokens - OAuth tokens for YouTube API
 * @param {string} [creatorChannelId] - Channel ID of the creator (to exclude their own comments)
 * @param {string} [tone] - Tone to use for replies (default: "Friendly")
 * @param {string} [videoTitle] - Title of the video for context
 * @returns {Promise<Object>} Results with successes and failures
 */
const autoReplyToComments = async (comments, tokens, { creatorChannelId = null, tone = "Friendly", videoTitle = null } = {}) => {
	if (!Array.isArray(comments) || comments.length === 0) {
		return { successes: [], failures: [], skipped: [] };
	}

	if (!tokens?.accessToken) {
		throw new Error("OAuth tokens required for auto-replying");
	}

	// Filter comments that are safe for automation
	const safeComments = comments.filter((comment) => {
		// Check if comment already has a reply
		if (comment.autoReplyId || comment.status === "auto-replied") {
			return false;
		}

		// Exclude comments made by the creator themselves
		if (creatorChannelId && comment.author?.channelId === creatorChannelId) {
			console.log(`[auto_reply] Skipping comment ${comment.id} - made by creator`);
			return false;
		}

		// Must have analysis data
		if (!comment.sentiment || !comment.risk) {
			return false;
		}

		// STRICT Criteria: MUST be low risk AND positive sentiment
		// Do NOT use should_automate as a fallback - only rely on explicit risk + sentiment
		// Handle both "low"/"medium"/"high" format and "low"/"high" format
		const riskValue = comment.risk?.toLowerCase();
		const isLowRisk = riskValue === "low";
		const isPositive = comment.sentiment?.toLowerCase() === "positive";

		// Only auto-reply if BOTH conditions are met (low risk AND positive sentiment)
		if (!isLowRisk || !isPositive) {
			console.log(`[auto_reply] Skipping comment ${comment.id} - risk: ${comment.risk} (${riskValue}), sentiment: ${comment.sentiment}`);
			return false;
		}

		console.log(`[auto_reply] Comment ${comment.id} qualifies for auto-reply - risk: ${comment.risk}, sentiment: ${comment.sentiment}`);
		return true;
	});

	if (safeComments.length === 0) {
		console.log("[auto_reply] No safe comments found for auto-reply");
		return { successes: [], failures: [], skipped: comments.length };
	}

	console.log(`[auto_reply] Found ${safeComments.length} safe comments for auto-reply out of ${comments.length} total`);

	const responseMap = {};
	const skipped = [];
	const failures = [];

	// Generate replies for safe comments
	for (const comment of safeComments) {
		try {
			const commentText = comment.text || "";
			const viewerName = comment.author?.displayName || null;

			if (!commentText.trim()) {
				skipped.push({
					commentId: comment.id,
					reason: "Empty comment text",
				});
				continue;
			}

			// Generate reply using OpenAI (to avoid missing API keys)
			const reply = await generateReplyWithOpenAI({
				commentText,
				tone,
				viewerName,
				videoTitle,
			});

			if (reply && reply.trim()) {
				responseMap[comment.id] = reply.trim();
			} else {
				skipped.push({
					commentId: comment.id,
					reason: "Failed to generate reply",
				});
			}
		} catch (err) {
			console.error(`[auto_reply] Failed to generate reply for comment ${comment.id}:`, err?.message || err);
			failures.push({
				commentId: comment.id,
				error: err?.message || "Failed to generate reply",
			});
		}
	}

	if (Object.keys(responseMap).length === 0) {
		console.log("[auto_reply] No replies generated, nothing to post");
		return {
			successes: [],
			failures: [...failures, ...skipped.map((s) => ({ commentId: s.commentId, error: s.reason }))],
			skipped: skipped.length,
		};
	}

	// Post all generated replies
	try {
		const result = await respondToComments(responseMap, tokens);

		return {
			successes: result.successes || [],
			failures: [...(result.failures || []), ...failures],
			skipped: skipped.length,
			updatedTokens: result.updatedTokens,
		};
	} catch (err) {
		console.error("[auto_reply] Failed to post replies:", err?.message || err);
		return {
			successes: [],
			failures: [
				...Object.keys(responseMap).map((commentId) => ({
					commentId,
					error: err?.message || "Failed to post replies",
				})),
				...failures,
			],
			skipped: skipped.length,
		};
	}
};

export { autoReplyToComments };

