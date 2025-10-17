// server.js (MODIFIED FOR OPENAI ONLY)

// --- 1. SETUP & IMPORTS ---
require('dotenv').config(); 
const express = require('express');
const bodyParser = require('body-parser');
const axios = require('axios'); 
const OpenAI = require('openai'); // <-- NEW IMPORT
const simpleGit = require('simple-git'); 
const fs = require('fs/promises'); 
const path = require('path');
const crypto = require('crypto'); 

const app = express();
const PORT = process.env.PORT || 3000;

// Middleware
app.use(bodyParser.json({ limit: '5mb' })); 

// --- 2. CONFIGURATION & CLIENTS ---

// Required Environment Variables (must be set on Render)
const STUDENT_SECRET = process.env.STUDENT_SECRET;
const GITHUB_PAT = process.env.GITHUB_PAT;
const GITHUB_USERNAME = process.env.GITHUB_USERNAME;

// Initialize OpenAI Client
// The client automatically reads OPENAI_API_KEY from the environment
if (!process.env.OPENAI_API_KEY) {
    console.error("FATAL ERROR: OPENAI_API_KEY is missing!");
}
const openai = new OpenAI({});
const MODEL = process.env.OPENAI_MODEL || "gpt-4o-mini"; // Using a fast, capable model


// --- 3. HELPER FUNCTIONS (UNCHANGED: decodeDataUri, postToEvaluation) ---

/**
 * Decodes a data URI into its base64 data and mime type.
 */
function decodeDataUri(dataUri) {
    const match = dataUri.match(/^data:(.*?);base64,(.*)$/);
    if (match && match.length === 3) {
        return { mimeType: match[1], data: match[2] };
    }
    return null;
}

/**
 * Generates app files using the OpenAI API.
 */
async function generateCode(requestPayload, existingCode = null) {
    const { brief, checks, attachments, round } = requestPayload;

    let systemPrompt = `You are an expert developer building a single-page web app.
        Generate the complete, minimal, and functional code for four files: 'index.html', 'script.js', 'README.md', and 'LICENSE'.
        The README must be professional and complete, following all requirements.
        The LICENSE must be an MIT License.
        
        **TASK ROUND:** ${round}
        **EVALUATION CHECKS (Must be met):** ${JSON.stringify(checks)}
        
        **Output Format:** Provide ONLY the file contents in separate markdown code blocks, labelled 'html', 'javascript', 'markdown', and 'license'. DO NOT add any extra prose or explanation outside of the code blocks.`;

    let userPrompt = `**TASK BRIEF:** ${brief}\n\n`;

    // Add existing code for revision
    if (existingCode) {
        userPrompt += `
            --- REVISION TASK ---
            Modify the existing code to meet the new brief.
            The existing code files are:
            ${existingCode}
            Your response must contain the FULL updated content for 'index.html', 'script.js', 'README.md', and 'LICENSE'.
            --- END REVISION ---
        `;
    }

    // Add attachments
    if (attachments && attachments.length > 0) {
        userPrompt += "\n**ATTACHMENTS (Integrate as necessary):**\n";
        attachments.forEach(attachment => {
            const decoded = decodeDataUri(attachment.url);
            if (decoded) {
                // OpenAI models can handle text/code/data descriptions or even images in the prompt
                userPrompt += `- File Name: ${attachment.name}, Type: ${decoded.mimeType}\n`;
            }
        });
    }

    console.log(`Sending prompt to OpenAI for Round ${round}...`);
    
    // Call the OpenAI API
    const completion = await openai.chat.completions.create({
        model: MODEL,
        messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userPrompt }
        ],
        temperature: 0.1, // Keep temperature low for reliable code generation
    });
    
    const text = completion.choices[0].message.content;
    
    // Simple regex to extract code blocks
    const extract = (label) => {
        const regex = new RegExp(`\`\`\`${label}\\n([\\s\\S]*?)\\n\`\`\``, 'i');
        const match = text.match(regex);
        return match ? match[1].trim() : `// Error: Could not extract ${label} code.`;
    };

    return {
        html: extract('html'),
        js: extract('javascript'),
        readme: extract('markdown'),
        license: extract('license'), 
    };
}


/**
 * Pings the evaluation URL with exponential backoff.
 */
async function postToEvaluation(payload, url) {
    let delay = 1000; 
    const maxRetries = 5;

    for (let i = 0; i < maxRetries; i++) {
        try {
            console.log(`Reporting to Evaluation API (Attempt ${i + 1})...`);
            await axios.post(url, payload, {
                headers: { 'Content-Type': 'application/json' }
            });
            console.log('Successfully reported to Evaluation API.');
            return;
        } catch (error) {
            console.warn(`Evaluation API failed (Status: ${error.response ? error.response.status : 'N/A'}). Retrying in ${delay / 1000}s...`);
            if (i < maxRetries - 1) {
                await new Promise(resolve => setTimeout(resolve, delay));
                delay *= 2; 
            } else {
                console.error("Failed to report to Evaluation API after all retries.");
                throw new Error("Evaluation API reporting failed.");
            }
        }
    }
}


// --- 4. MAIN API ENDPOINT (LOGIC UNCHANGED) ---

app.post('/api-endpoint', async (req, res) => {
    const requestPayload = req.body;
    const { email, secret, task, round, nonce, brief, evaluation_url } = requestPayload;

    console.log(`\n--- Received Request (Round ${round}) for Task ${task} ---`);

    // 4a. Verify Secret
    if (secret !== STUDENT_SECRET) {
        console.warn(`Secret mismatch for email: ${email}. Rejecting.`);
        return res.status(403).json({ success: false, error: 'Invalid secret.' });
    }

    // Immediately send 200 OK response to the client
    res.status(200).json({ success: true, message: `Received request for Round ${round}. Processing...` });

    // --- ASYNCHRONOUS WORKFLOW START ---
    const tempDir = path.join('/tmp', `repo-${task}-${crypto.randomBytes(4).toString('hex')}`);
    
    try {
        
        const REPO_NAME = `llm-project-${task}`;
        const REPO_URL = `https://github.com/${GITHUB_USERNAME}/${REPO_NAME}`;
        const PAGES_URL = `https://${GITHUB_USERNAME.toLowerCase()}.github.io/${REPO_NAME}/`;
        const GIT_AUTH_URL = `https://${GITHUB_USERNAME}:${GITHUB_PAT}@github.com/${GITHUB_USERNAME}/${REPO_NAME}.git`;
        
        let commitSha;
        let generatedFiles;

        if (round === 1) {
            // --- ROUND 1: BUILD & DEPLOY NEW REPO ---
            
            // 1. CREATE the repository via GitHub API (most reliable method)
            console.log(`Attempting to create GitHub repository: ${REPO_NAME}`);
            await axios.post(`https://api.github.com/user/repos`, {
                name: REPO_NAME,
                private: false, // Must be public
                auto_init: false,
            }, {
                headers: {
                    Authorization: `token ${GITHUB_PAT}`,
                    'Content-Type': 'application/json'
                }
            });
            console.log('GitHub repository created successfully.');
            
            // 2. Generate Code
            generatedFiles = await generateCode(requestPayload);

            // 3. Setup temporary local folder & write files
            await fs.mkdir(tempDir, { recursive: true });
            await fs.writeFile(path.join(tempDir, 'index.html'), generatedFiles.html);
            await fs.writeFile(path.join(tempDir, 'script.js'), generatedFiles.js);
            await fs.writeFile(path.join(tempDir, 'README.md'), generatedFiles.readme);
            await fs.writeFile(path.join(tempDir, 'LICENSE'), generatedFiles.license);
            
            // 4. GitHub Workflow
            const git = simpleGit(tempDir);
            await git.init();
            await git.add('.');
            await git.commit('Initial LLM-generated app for Round 1');
            
            await git.addRemote('origin', GIT_AUTH_URL);
            await git.push('origin', 'master', { '--set-upstream': null });
            
            // 5. Get the commit SHA
            commitSha = (await git.revparse(['HEAD'])).trim();
            console.log(`Round 1 Deployment complete. Commit SHA: ${commitSha}`);


        } else if (round === 2) {
            // --- ROUND 2: REVISE EXISTING REPO ---
            
            // 1. Clone existing repo
            const git = simpleGit();
            await git.clone(GIT_AUTH_URL, tempDir);
            
            // 2. Read existing code for LLM context
            const existingCode = `
                index.html: \n${await fs.readFile(path.join(tempDir, 'index.html'), 'utf-8')}
                script.js: \n${await fs.readFile(path.join(tempDir, 'script.js'), 'utf-8')}
                README.md: \n${await fs.readFile(path.join(tempDir, 'README.md'), 'utf-8')}
            `;

            // 3. Generate revised code
            generatedFiles = await generateCode(requestPayload, existingCode);

            // 4. Overwrite files
            await fs.writeFile(path.join(tempDir, 'index.html'), generatedFiles.html);
            await fs.writeFile(path.join(tempDir, 'script.js'), generatedFiles.js);
            await fs.writeFile(path.join(tempDir, 'README.md'), generatedFiles.readme);

            // 5. Commit and Push
            const repo = simpleGit(tempDir);
            await repo.add('.');
            await repo.commit(`Revision for Round 2: ${brief.substring(0, 40)}...`);
            await repo.push('origin', 'master');
            
            // 6. Get the new commit SHA
            commitSha = (await repo.revparse(['HEAD'])).trim();
            console.log(`Round 2 Revision complete. New Commit SHA: ${commitSha}`);
        }

        // --- REPORTING ---
        const evaluationPayload = {
            email,
            task,
            round,
            nonce,
            repo_url: REPO_URL,
            commit_sha: commitSha,
            pages_url: PAGES_URL,
        };

        // Post to the Instructor's evaluation URL
        await postToEvaluation(evaluationPayload, evaluation_url);
        
    } catch (error) {
        console.error(`CRITICAL ERROR during Task ${task} Round ${round} processing:`, error.message);
    } finally {
        // Clean up the temporary local folder
        try {
            await fs.rm(tempDir, { recursive: true, force: true });
            console.log(`Cleaned up temporary directory: ${tempDir}`);
        } catch(e) {
            console.warn(`Failed to clean up temp directory ${tempDir}: ${e.message}`);
        }
    }
});


// --- 5. HEALTH CHECK ---

app.get('/', (req, res) => {
    const secretStatus = STUDENT_SECRET ? 'OK' : 'MISSING!';
    const patStatus = GITHUB_PAT ? 'OK' : 'MISSING!';
    res.send(`LLM Code Deployment Project API is running. Model: ${MODEL}. Secrets: Student=${secretStatus}, PAT=${patStatus}`);
});


// --- 6. START SERVER ---

app.listen(PORT, () => {
    console.log(`Server listening on port ${PORT}`);
});