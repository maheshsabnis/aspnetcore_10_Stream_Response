// Azure.Core — provides AzureKeyCredential for authenticating with Azure services
using Azure;
// Azure.AI.OpenAI — provides AzureOpenAIClient to connect to Azure OpenAI deployments
using Azure.AI.OpenAI;
// Microsoft.Extensions.AI — provides IChatClient, ChatMessage, ChatRole abstractions
using Microsoft.Extensions.AI;

// Create the WebApplicationBuilder, which wires up configuration (appsettings.json,
// environment variables, command-line args) and the dependency injection container.
var builder = WebApplication.CreateBuilder(args);

// Register MVC services so the app can serve Razor Views via Controllers.
// This enables routing to HomeController and rendering of .cshtml files.
builder.Services.AddControllersWithViews();

// Register IChatClient in the DI container so it can be injected into endpoints.
// Step 1 — AzureOpenAIClient: authenticates to the Azure OpenAI resource using
//           the endpoint URL and API key read from appsettings.json.
// Step 2 — GetChatClient(deploymentName): returns an OpenAI.Chat.ChatClient scoped
//           to the specific model deployment (e.g. "gpt-4o") on that resource.
// Step 3 — AsIChatClient(): wraps the OpenAI ChatClient in the Microsoft.Extensions.AI
//           IChatClient abstraction, decoupling the app from the concrete SDK type.
builder.Services.AddChatClient(
    new AzureOpenAIClient(
        new Uri(builder.Configuration["AzureOpenAI:Endpoint"]!),       // Azure OpenAI resource endpoint
        new AzureKeyCredential(builder.Configuration["AzureOpenAI:ApiKey"]!) // API key for authentication
    ).GetChatClient(builder.Configuration["AzureOpenAI:DeploymentName"]!)    // target deployment name
     .AsIChatClient()                                                          // wrap as IChatClient
);

// Build the WebApplication from the configured builder.
// After this point, no further services can be registered.
var app = builder.Build();

// Configure the HTTP request pipeline differently for non-development environments.
if (!app.Environment.IsDevelopment())
{
    // Catch unhandled exceptions and redirect to the /Home/Error action.
    app.UseExceptionHandler("/Home/Error");
    // Add HTTP Strict-Transport-Security (HSTS) header to enforce HTTPS in browsers.
    app.UseHsts();
}

// Redirect all HTTP requests to HTTPS automatically.
app.UseHttpsRedirection();

// Serve static files (CSS, JS, images) from the wwwroot folder without going through MVC.
app.UseStaticFiles();

// Add endpoint routing middleware so the app can match URLs to endpoints/controllers.
app.UseRouting();

// Add the authorization middleware (required even when no authorization policies are used,
// as it must appear after UseRouting and before MapControllerRoute).
app.UseAuthorization();

// Map the default MVC route: {controller}/{action}/{id?}
// Defaults: HomeController.Index() handles requests to the root URL "/".
app.MapControllerRoute(
    name: "default",
    pattern: "{controller=Home}/{action=Index}/{id?}");

// ── SSE Streaming Endpoint ────────────────────────────────────────────────────
// POST /chat/stream — accepts a JSON body { "question": "..." } and streams the
// Azure OpenAI response back to the browser using Server-Sent Events (SSE).
// IChatClient and HttpResponse are resolved from DI / the HTTP context automatically.
app.MapPost("/chat/stream", async (ChatStreamRequest req, IChatClient chatClient, HttpResponse response) =>
{
    // Set the Content-Type to text/event-stream so the browser treats this as an SSE connection.
    response.Headers.ContentType = "text/event-stream";
    // Disable caching so the browser never serves a stale response from its cache.
    response.Headers.CacheControl = "no-cache";
    // Keep the TCP connection alive for the duration of the stream.
    response.Headers.Connection = "keep-alive";

    // Build the message list that will be sent to Azure OpenAI.
    // The System message defines the assistant's persona and restricts it to technical topics.
    // The User message carries the question submitted by the user from the browser.
    var messages = new List<ChatMessage>
    {
        new ChatMessage(ChatRole.System,
            """
            You are a senior technical expert assistant specializing in software engineering.
            Answer only technical questions about: programming languages, software architecture,
            databases, cloud computing, DevOps, APIs, frameworks, security, networking, and
            related technology topics. Format code examples using markdown code blocks.
            For non-technical questions, politely decline and ask the user to submit a technical question.
            Be thorough, clear, and provide practical examples where helpful.
            """),
        // User message — the question typed by the user in the browser
        new ChatMessage(ChatRole.User, req.Question)
    };

    try
    {
        // GetStreamingResponseAsync sends the messages to Azure OpenAI and returns an
        // IAsyncEnumerable that yields one StreamingChatCompletionUpdate per token.
        // The await foreach loop processes each token as it arrives without buffering the full response.
        await foreach (var update in chatClient.GetStreamingResponseAsync(messages))
        {
            // update.Text contains the text of the current token (may be empty for metadata updates).
            if (!string.IsNullOrEmpty(update.Text))
            {
                // Serialize the token as JSON to safely encode special characters
                // (newlines, quotes, etc.) that would break the SSE wire format.
                var json = System.Text.Json.JsonSerializer.Serialize(new { text = update.Text });

                // Write the SSE message to the response body.
                // SSE format requires "data: <payload>\n\n" — the double newline signals end of event.
                await response.WriteAsync($"data: {json}\n\n");

                // Flush immediately so the browser receives each token as it arrives
                // rather than waiting for the internal buffer to fill up.
                await response.Body.FlushAsync();
            }
        }

        // Send a sentinel event to tell the browser the stream has finished.
        // chat.js listens for {"done":true} to trigger markdown rendering and progress completion.
        await response.WriteAsync("data: {\"done\":true}\n\n");
        await response.Body.FlushAsync();
    }
    catch (Exception ex)
    {
        // If Azure OpenAI or the network throws, send the error message as an SSE event.
        // chat.js detects the "error" property and shows the error alert on the page.
        var errorJson = System.Text.Json.JsonSerializer.Serialize(new { error = ex.Message });
        await response.WriteAsync($"data: {errorJson}\n\n");
        await response.Body.FlushAsync();
    }
// DisableAntiforgery() exempts this minimal API endpoint from the antiforgery token check.
// The SSE endpoint is called via fetch() with JSON, not a browser form POST,
// so there is no antiforgery cookie/header in the request.
}).DisableAntiforgery();

// Start the web server and begin listening for incoming HTTP requests.
app.Run();

// ── Request DTO ───────────────────────────────────────────────────────────────
// Positional record used to deserialize the JSON request body { "question": "..." }.
// ASP.NET Core's minimal API model binding maps the "question" JSON property
// to the Question parameter automatically when the Content-Type is application/json.
record ChatStreamRequest(string Question);
