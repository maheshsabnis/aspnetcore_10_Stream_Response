/* ═══════════════════════════════════════════════════════════════════════════
   chat.js — Client-side logic for the TechChat AI streaming chat interface.

   Flow:
     1. User types a question and clicks Ask (or presses Ctrl+Enter).
     2. askQuestion() POSTs the question to /chat/stream on the server.
     3. The server responds with a text/event-stream (SSE) connection and sends
        one JSON token per event while Azure OpenAI generates the answer.
     4. Each token is appended to the <pre> streaming display in real time.
     5. A progress bar advances asymptotically while tokens are arriving.
     6. When the server sends {"done":true}, renderMarkdown() converts the
        accumulated raw text into formatted HTML and syntax-highlighted code.
   ═══════════════════════════════════════════════════════════════════════════ */


/* ── Module-level State Variables ───────────────────────────────────────────
   These variables persist across function calls for the lifetime of the page.
   They track the current streaming session so that concurrent requests,
   partial clears, and progress updates all stay in sync.                    */

// isStreaming — true while a fetch/SSE request is in flight.
// Prevents a second request being fired before the first one completes.
let isStreaming = false;

// fullResponseText — accumulates every token received from the server.
// Used by renderMarkdown() to parse the complete text after streaming ends,
// and by copyResponse() to write the full answer to the clipboard.
let fullResponseText = '';

// tokenCounter — counts how many SSE token events have been received.
// Displayed next to the progress bar as a live "N tokens" indicator.
let tokenCounter = 0;

// progressValue — current percentage (0–100) of the progress bar fill.
// Tracked here so advanceProgress() can read and update it each tick.
let progressValue = 0;

// progressAnimFrame — holds the setTimeout handle returned by advanceProgress().
// Stored so stopProgressAnimation() can cancel the recurring timer via clearTimeout().
let progressAnimFrame = null;


/* ── DOM Reference Helpers ───────────────────────────────────────────────────
   Each constant is an arrow function that calls getElementById() on demand.
   Using functions (rather than caching element references at load time) ensures
   the correct live element is always returned even if the DOM is re-rendered.  */

const questionInput   = () => document.getElementById('questionInput');   // textarea for the user's question
const askBtn          = () => document.getElementById('askBtn');           // "Ask" submit button
const clearBtn        = () => document.getElementById('clearBtn');         // "Clear" reset button
const progressSection = () => document.getElementById('progressSection'); // wrapper div for progress bar + labels
const progressBar     = () => document.getElementById('progressBar');     // inner fill div of the Bootstrap progress bar
const progressLabel   = () => document.getElementById('progressLabel');   // status text beside the spinner
const tokenCount      = () => document.getElementById('tokenCount');      // "N tokens" counter label
const responseCard    = () => document.getElementById('responseCard');    // card that wraps the AI response area
const streamingText   = () => document.getElementById('streamingText');   // <pre> shown during streaming (raw text)
const renderedResp    = () => document.getElementById('renderedResponse');// <div> shown after streaming (rendered markdown)
const errorAlert      = () => document.getElementById('errorAlert');      // Bootstrap alert for error messages
const errorMessage    = () => document.getElementById('errorMessage');    // <span> inside the error alert that holds the message text
const charCount       = () => document.getElementById('charCount');       // character count label below the textarea


/* ── DOMContentLoaded — Initialise Page-level Event Listeners ────────────────
   Runs once when the HTML document has fully parsed (before images/CSS load).
   Attaches the two textarea event listeners that must be ready before user input. */
document.addEventListener('DOMContentLoaded', () => {

    /*
     * 'input' event — fires on every keystroke, paste, cut, or voice input.
     * Reads the current length of the textarea value and updates the character
     * counter label, pluralising "character" correctly (1 character / 2 characters).
     */
    questionInput().addEventListener('input', () => {
        const len = questionInput().value.length;
        charCount().textContent = `${len} character${len !== 1 ? 's' : ''}`;
    });

    /*
     * 'keydown' event — fires on every key press inside the textarea.
     * Checks for Ctrl+Enter (Windows/Linux) as a keyboard shortcut to submit.
     * e.preventDefault() stops the browser from inserting a newline on Enter.
     * askQuestion() is then called exactly as if the Ask button were clicked.
     */
    questionInput().addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && e.ctrlKey) {
            e.preventDefault(); // prevent newline insertion in the textarea
            askQuestion();      // trigger the same submit logic as the Ask button
        }
    });
});


/* ── setProgress(value, label) ───────────────────────────────────────────────
   Updates the Bootstrap progress bar fill width and optional status label.

   Parameters:
     value  — desired progress percentage (clamped to 0–100 by Math.min/max).
     label  — optional string to display in the status label beside the spinner;
              pass null/undefined to leave the current label unchanged.

   How it works:
     - Math.max(0, value) prevents the bar from going below 0%.
     - Math.min(100, ...)  prevents it from exceeding 100%.
     - style.width drives the CSS transition defined in site.css (0.3s ease).
     - aria-valuenow keeps the element accessible for screen readers.            */
function setProgress(value, label) {
    progressValue = Math.min(100, Math.max(0, value)); // clamp to valid 0–100 range
    progressBar().style.width = progressValue + '%';   // move the fill bar
    progressBar().setAttribute('aria-valuenow', progressValue); // update ARIA attribute
    if (label) progressLabel().textContent = label;    // update status text if provided
}


/* ── advanceProgress() ───────────────────────────────────────────────────────
   Recursive timer-based function that animates the progress bar while streaming.

   Uses an asymptotic easing formula: each tick moves 4% of the remaining gap
   toward 90%, so early ticks advance quickly (feels responsive) and later ticks
   slow to a crawl near 90% (avoids reaching 100% before the stream is done).

   Math:
     increment = (90 - current) × 0.04
     e.g. at 0%  → +3.6%,  at 50% → +1.6%,  at 85% → +0.2%
   Math.max(increment, 0.3) ensures a minimum visible movement each tick.

   The function re-schedules itself every 150 ms via setTimeout().
   It is cancelled by stopProgressAnimation() when streaming ends.            */
function advanceProgress() {
    if (progressValue < 90) {
        // Calculate how much to advance — slows down as it approaches 90%
        const increment = (90 - progressValue) * 0.04;
        setProgress(progressValue + Math.max(increment, 0.3)); // minimum step of 0.3%
    }
    // Re-schedule this function after 150 ms to keep the animation running
    progressAnimFrame = setTimeout(advanceProgress, 150);
}


/* ── stopProgressAnimation() ─────────────────────────────────────────────────
   Cancels the recurring advanceProgress() timer.

   Called when streaming ends (via completeProgress) or when an error occurs,
   so the bar stops moving before being hidden or completed.
   Resets progressAnimFrame to null as a safety guard against double-cancellation. */
function stopProgressAnimation() {
    if (progressAnimFrame) {
        clearTimeout(progressAnimFrame); // cancel the pending setTimeout callback
        progressAnimFrame = null;        // clear the handle so it cannot be cancelled twice
    }
}


/* ── completeProgress() ──────────────────────────────────────────────────────
   Called when the server sends the {"done":true} sentinel at the end of the stream.

   Steps:
     1. Stops the asymptotic animation timer.
     2. Removes Bootstrap's striped/animated classes so the bar appears solid.
     3. Jumps the fill to 100% with the label "Response complete".
     4. Hides the entire progress section after a 1.2-second delay,
        giving the user time to see the completed bar before it disappears.     */
function completeProgress() {
    stopProgressAnimation(); // stop the recurring animation timer

    // Remove animated stripe effect — bar becomes a solid fill at completion
    progressBar().classList.remove('progress-bar-animated', 'progress-bar-striped');

    // Jump fill to 100% and update the status label
    setProgress(100, 'Response complete');

    // Hide the progress section after 1200 ms so the user sees the completed bar briefly
    setTimeout(() => {
        progressSection().classList.add('d-none');
    }, 1200);
}


/* ── askQuestion() ───────────────────────────────────────────────────────────
   Main entry point — triggered by the Ask button (onclick) or Ctrl+Enter.

   Responsibilities:
     - Validates that the textarea is not empty and no request is already in flight.
     - Resets all UI state from any previous response.
     - POSTs the question as JSON to the server's /chat/stream endpoint.
     - Opens a ReadableStream reader on the response body to process SSE data.
     - Buffers partial SSE chunks, parses complete "data: ..." lines as JSON,
       and routes each parsed event to the correct handler (text/done/error).
     - Restores the UI (re-enables inputs, resets the Ask button) in the finally block
       so it always runs regardless of whether the stream succeeded or threw.    */
async function askQuestion() {

    // Read and trim the textarea — trim() removes accidental leading/trailing whitespace
    const question = questionInput().value.trim();

    // Guard: if the textarea is empty, focus it and return without sending a request
    if (!question) {
        questionInput().focus();
        return;
    }

    // Guard: if a stream is already in progress, ignore the second click
    if (isStreaming) return;

    // ── Reset module state for the new request ──
    isStreaming = true;       // flag that a request is now in flight
    fullResponseText = '';    // clear accumulated response text from any previous session
    tokenCounter = 0;         // reset token count to zero
    progressValue = 0;        // reset progress bar to 0%

    // ── Disable UI inputs to prevent interaction during streaming ──
    askBtn().disabled = true; // prevent double-submit
    // Replace button label with a Bootstrap spinner while waiting
    askBtn().innerHTML = '<span class="spinner-border spinner-border-sm me-1"></span>Thinking...';
    questionInput().disabled = true; // prevent editing the question mid-stream

    // ── Clear any leftover content from the previous response ──
    hideError();                                   // hide the error alert if it was showing
    responseCard().classList.add('d-none');        // hide the response card until first token arrives
    streamingText().textContent = '';              // clear raw streaming text
    renderedResp().innerHTML = '';                 // clear rendered markdown HTML
    renderedResp().classList.add('d-none');        // hide the rendered div
    streamingText().classList.remove('d-none');    // show the raw <pre> for incoming tokens

    // ── Initialise and show the progress bar ──
    progressBar().classList.add('progress-bar-animated', 'progress-bar-striped'); // enable stripe animation
    setProgress(5, 'Connecting to Azure OpenAI...'); // start at 5% to give immediate visual feedback
    progressSection().classList.remove('d-none');    // make the progress section visible
    tokenCount().textContent = '0 tokens';           // reset token counter label

    // Show the response card immediately so the progress bar has context below it
    responseCard().classList.remove('d-none');

    // Start the asymptotic progress animation after a 300 ms delay
    // (gives the fetch time to initiate before the bar starts moving)
    setTimeout(() => advanceProgress(), 300);

    try {
        /*
         * POST the question to the server's SSE endpoint as a JSON body.
         * The server returns Content-Type: text/event-stream and keeps the
         * connection open, writing "data: {...}\n\n" lines for each token.
         */
        const response = await fetch('/chat/stream', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' }, // tell the server to expect JSON
            body: JSON.stringify({ question })                // serialize { question: "..." }
        });

        // If the server returned a non-2xx HTTP status, throw immediately
        // so the catch block can display the error (e.g. 500 Internal Server Error)
        if (!response.ok) {
            throw new Error(`Server error: ${response.status} ${response.statusText}`);
        }

        // Advance the progress bar to 15% once the connection is established
        setProgress(15, 'Receiving response...');

        /*
         * Obtain a ReadableStreamDefaultReader from the response body.
         * Unlike EventSource (which only supports GET), this approach supports POST
         * and gives direct access to the raw byte stream.
         */
        const reader = response.body.getReader();

        /*
         * TextDecoder converts the incoming Uint8Array chunks to UTF-8 strings.
         * { stream: true } tells it to carry over any partial multi-byte characters
         * at the end of a chunk into the next decode call.
         */
        const decoder = new TextDecoder();

        /*
         * buffer holds any partial SSE line that was split across two fetch chunks.
         * e.g. if a chunk ends mid-line "data: {\"te", the next chunk starts with
         * "xt\":\"hello\"}\n\n" — they must be joined before parsing.
         */
        let buffer = '';

        // Read chunks from the stream until the server closes the connection
        while (true) {
            /*
             * reader.read() resolves with { done, value }.
             * done = true means the server closed the stream (connection ended).
             * value is a Uint8Array containing the raw bytes of the current chunk.
             */
            const { done, value } = await reader.read();
            if (done) break; // server closed the SSE connection — exit the loop

            // Decode the raw bytes to a UTF-8 string and append to the line buffer
            buffer += decoder.decode(value, { stream: true });

            /*
             * Split the buffer on newlines to extract complete SSE lines.
             * SSE format: each event ends with \n\n, so lines are \n-separated.
             * After the split, the last element may be an incomplete line
             * (not yet terminated by \n), so we pop it back into the buffer.
             */
            const lines = buffer.split('\n');
            buffer = lines.pop(); // keep the last incomplete fragment for the next chunk

            // Process each complete line extracted from the buffer
            for (const line of lines) {
                // SSE lines that carry data start with "data: " — skip all others
                // (e.g. blank lines used as event delimiters, comment lines starting with ":")
                if (!line.startsWith('data: ')) continue;

                // Strip the "data: " prefix (6 characters) to get the raw JSON string
                const jsonStr = line.slice(6).trim();
                if (!jsonStr) continue; // skip blank data lines

                // Parse the JSON payload — skip malformed lines rather than crashing
                let parsed;
                try { parsed = JSON.parse(jsonStr); } catch { continue; }

                // ── Route the parsed event ──

                // Server sent an error — re-throw so the catch block handles it
                if (parsed.error) {
                    throw new Error(parsed.error);
                }

                // Server sent the done sentinel — streaming is complete
                if (parsed.done) {
                    renderMarkdown();    // convert accumulated raw text to formatted HTML
                    completeProgress();  // animate the bar to 100% and then hide it
                    break;
                }

                // Server sent a text token — append it to the live display
                if (parsed.text) {
                    fullResponseText += parsed.text; // accumulate for markdown rendering and clipboard copy

                    tokenCounter++; // increment token count for the live counter label

                    // Update the <pre> element with the full text so far
                    // (setting textContent replaces the whole element — safe from XSS)
                    streamingText().textContent = fullResponseText;

                    // Update the token counter label with correct pluralisation
                    tokenCount().textContent = `${tokenCounter} token${tokenCounter !== 1 ? 's' : ''}`;

                    // Smooth-scroll the streaming text into view as new tokens arrive
                    // block:'end' keeps the bottom of the element visible
                    streamingText().scrollIntoView({ behavior: 'smooth', block: 'end' });
                }
            }
        }

    } catch (err) {
        // ── Error handler — runs for network failures, non-OK HTTP status, or server error events ──
        stopProgressAnimation();                  // stop the bar from continuing to advance
        progressSection().classList.add('d-none'); // hide the progress section
        // Display the error message; fall back to a generic message if err.message is empty
        showError(err.message || 'An unexpected error occurred. Please try again.');
        // If no tokens were received, hide the empty response card
        if (!fullResponseText) {
            responseCard().classList.add('d-none');
        }

    } finally {
        /*
         * finally always runs — whether the stream succeeded, errored, or was aborted.
         * Restores the UI to an interactive state so the user can ask another question.
         */
        isStreaming = false;          // clear the in-flight flag
        askBtn().disabled = false;    // re-enable the Ask button
        // Restore the Ask button's original icon and label
        askBtn().innerHTML = '<i class="bi bi-send-fill me-1"></i>Ask';
        questionInput().disabled = false; // re-enable the textarea
        questionInput().focus();          // return focus so the user can type immediately
    }
}


/* ── renderMarkdown() ────────────────────────────────────────────────────────
   Converts the accumulated raw response text to formatted HTML after streaming ends.

   Why render only after completion (not during streaming)?
   Parsing markdown incrementally would produce broken HTML on every token
   (e.g. an unclosed ``` block mid-stream). Waiting for the full text guarantees
   the markdown is valid and the output is stable.

   Steps:
     1. Configure marked.js options (line breaks, GitHub Flavored Markdown).
     2. Parse fullResponseText to an HTML string.
     3. Inject the HTML into the rendered div.
     4. Find every <pre><code> block and apply highlight.js syntax colouring.
     5. Swap visibility: hide the raw <pre>, show the rendered <div>.
   Falls back to leaving the raw text visible if marked.parse() throws.        */
function renderMarkdown() {
    // Guard: if there is no text to render, exit immediately
    if (!fullResponseText) return;

    try {
        // Configure marked.js before parsing:
        // breaks:true  — converts single \n to <br> (makes AI line breaks visible)
        // gfm:true     — enables GitHub Flavored Markdown (tables, fenced code blocks, strikethrough)
        marked.setOptions({
            breaks: true,
            gfm: true
        });

        // Parse the entire accumulated response text into an HTML string
        const html = marked.parse(fullResponseText);

        // Inject the generated HTML into the rendered response container
        // (innerHTML is safe here because the content comes from Azure OpenAI, not raw user input)
        renderedResp().innerHTML = html;

        // Apply syntax highlighting to every <code> element inside a <pre> block.
        // hljs.highlightElement() detects the language automatically and adds CSS classes.
        renderedResp().querySelectorAll('pre code').forEach(block => {
            hljs.highlightElement(block);
        });

        // Hide the raw monospace <pre> — no longer needed now that markdown is rendered
        streamingText().classList.add('d-none');
        // Show the rendered HTML div
        renderedResp().classList.remove('d-none');

    } catch {
        // If marked.js fails for any reason, keep the raw text visible as a fallback
        streamingText().classList.remove('d-none');
        renderedResp().classList.add('d-none');
    }
}


/* ── clearAll() ──────────────────────────────────────────────────────────────
   Resets the entire page to its initial empty state.
   Triggered by the Clear button (onclick="clearAll()").

   Guard: does nothing while a stream is in progress to prevent clearing
   a response that is still being received.

   Resets:
     - Textarea value and character counter label.
     - Response card and progress section visibility.
     - Streaming text and rendered markdown content.
     - Module-level state variables (fullResponseText, tokenCounter).
     - Error alert visibility.
   Returns focus to the textarea so the user can immediately type a new question. */
function clearAll() {
    // Do not allow clearing while a response is still streaming
    if (isStreaming) return;

    questionInput().value = '';                        // empty the textarea
    charCount().textContent = '0 characters';          // reset the character counter label
    responseCard().classList.add('d-none');            // hide the response card
    progressSection().classList.add('d-none');         // hide the progress bar section
    streamingText().textContent = '';                  // clear raw streaming text content
    renderedResp().innerHTML = '';                     // clear rendered markdown HTML
    fullResponseText = '';                             // reset the accumulated response string
    tokenCounter = 0;                                  // reset the token counter
    hideError();                                       // hide any visible error alert
    questionInput().focus();                           // return keyboard focus to the textarea
}


/* ── copyResponse() ──────────────────────────────────────────────────────────
   Copies the full AI response text to the user's clipboard.
   Triggered by the clipboard icon button in the response card header.

   Uses the modern navigator.clipboard.writeText() Async Clipboard API.
   On success, briefly swaps the clipboard icon for a checkmark (✓) for 1.5 s
   to give the user visual confirmation, then restores the original icon.

   Guard: exits immediately if fullResponseText is empty (nothing to copy).     */
function copyResponse() {
    // Nothing to copy if the response text is empty
    if (!fullResponseText) return;

    // Write the plain-text response to the clipboard asynchronously
    navigator.clipboard.writeText(fullResponseText).then(() => {
        // Find the copy button by its onclick attribute
        const btn = document.querySelector('[onclick="copyResponse()"]');
        const original = btn.innerHTML; // save the current icon HTML to restore it later

        // Temporarily replace the clipboard icon with a green checkmark
        btn.innerHTML = '<i class="bi bi-check2"></i>';

        // Restore the original clipboard icon after 1500 ms
        setTimeout(() => { btn.innerHTML = original; }, 1500);
    });
}


/* ── showError(message) ──────────────────────────────────────────────────────
   Displays the Bootstrap danger alert with the provided error message text.
   Called from the catch block in askQuestion() when the stream fails.

   Parameter:
     message — the error string to display inside the alert.                    */
function showError(message) {
    errorMessage().textContent = message;          // set the error text inside the alert
    errorAlert().classList.remove('d-none');       // make the alert visible
}


/* ── hideError() ─────────────────────────────────────────────────────────────
   Hides the Bootstrap danger alert and clears its message text.
   Called at the start of each new askQuestion() call and by clearAll()
   so stale errors from a previous request do not persist into a new one.      */
function hideError() {
    errorAlert().classList.add('d-none');   // hide the alert element
    errorMessage().textContent = '';        // clear the message text to avoid stale content
}
