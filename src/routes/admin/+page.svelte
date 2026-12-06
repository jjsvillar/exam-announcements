<script lang="ts">
    import { onMount } from "svelte";
    import type { ExamState } from "$lib/types";
    import { validBreaks, MAX_BREAK_MESSAGE_LENGTH } from "$lib/breaks.js";

    let examState: ExamState = $state({
        examStartTime: null,
        examEndTime: null,
        breaks: [],
        preExamInstructions: "",
        generalInstructions: "",
        clarifications: "",
        theme: "dark",
        backgroundType: "image",
        backgroundUrl: "",
        audioUrl: "",
        courseName: "",
        examTitle: "",
    });

    let startDate = $state("");
    let endDate = $state("");
    let breakRows: ExamState["breaks"] = $state([]);
    let invalidStoredBreaks = $state(false);
    let hostTimeZone = $state("Loading server timezone…");

    function toLocalDateTime(timestamp: number | null) {
        if (timestamp === null) return "";

        const date = new Date(timestamp);
        const localDate = new Date(
            date.getTime() - date.getTimezoneOffset() * 60000,
        );
        return localDate.toISOString().slice(0, 16);
    }

    onMount(() => {
        fetch("/api/time", { cache: "no-store" }).then((response) => response.json())
            .then((clock) => { hostTimeZone = clock.timeZone; })
            .catch(() => { hostTimeZone = "Server timezone unavailable"; });
        // Keep the admin form synchronized with every pushed state update.
        const es = new EventSource("/api/events");
        es.onmessage = (event) => {
            const data = JSON.parse(event.data);
            examState = data;
            invalidStoredBreaks = !validBreaks(data.breaks);
            breakRows = invalidStoredBreaks ? [] : data.breaks.map((row: ExamState["breaks"][number]) => ({ ...row }));

            startDate = toLocalDateTime(examState.examStartTime);
            endDate = toLocalDateTime(examState.examEndTime);
        };

        return () => es.close();
    });

    async function uploadFile(
        event: Event,
        targetField: "backgroundUrl" | "audioUrl",
    ) {
        const input = event.target as HTMLInputElement;
        if (!input.files || input.files.length === 0) return;

        const file = input.files[0];
        const formData = new FormData();
        formData.append("file", file);

        try {
            const res = await fetch("/api/upload", {
                method: "POST",
                body: formData,
            });
            const data = await res.json();
            if (data.success) {
                examState[targetField] = data.url;
                if (targetField === "backgroundUrl") {
                    examState.backgroundType = "image";
                }
            } else {
                alert("Upload failed: " + data.error);
            }
        } catch (e) {
            alert("Upload error: " + e);
        }
    }

    async function save() {
        if (invalidStoredBreaks) {
            alert("Reset the invalid stored break schedule before saving.");
            return false;
        }
        if (!validBreaks(breakRows)) {
            alert(`Each break needs a unique HH:mm time and a message of at most ${MAX_BREAK_MESSAGE_LENGTH} characters.`);
            return false;
        }
        const startTime = startDate ? new Date(startDate).getTime() : null;
        const endTime = endDate ? new Date(endDate).getTime() : null;

        if (startTime !== null && endTime !== null && endTime <= startTime) {
            alert("Time end must be later than time start.");
            return false;
        }

        examState.examStartTime = startTime;
        examState.examEndTime = endTime;
        examState.breaks = breakRows;

        try {
            const res = await fetch("/api/state", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(examState),
            });
            if (res.ok) {
                return true;
            } else {
                alert("Error saving.");
            }
        } catch (e) {
            alert("Error saving: " + e);
        }

        return false;
    }

    function setBackgroundType(backgroundType: ExamState["backgroundType"]) {
        if (examState.backgroundType !== backgroundType) {
            examState.backgroundUrl = "";
        }
        examState.backgroundType = backgroundType;
    }

    function refreshSync() {
        // Just saving triggers the state update which client listens to.
        // The client logic should handle re-syncing on update.
        // We can explicitly clear and re-set to force it if needed, but save should work.
        save().then((saved) => {
            if (saved) alert("Saved & Synced!");
        });
    }
</script>

<div class="admin-container">
    <h1>Exam Timer Admin</h1>

    <div class="card">
        <div class="control-group">
            <label for="courseName">Course Name</label>
            <input
                type="text"
                id="courseName"
                bind:value={examState.courseName}
                placeholder="e.g. CS 136"
            />
        </div>

        <div class="control-group">
            <label for="examTitle">Exam Title</label>
            <input
                type="text"
                id="examTitle"
                bind:value={examState.examTitle}
                placeholder="e.g. Long Exam 1"
            />
        </div>

        <div class="control-group">
            <label for="startTime">Time Start</label>
            <input
                type="datetime-local"
                id="startTime"
                bind:value={startDate}
            />
            <div class="help-text">Basis of the pre-exam countdown.</div>
        </div>

        <div class="control-group">
            <label for="endTime">Time End</label>
            <input
                type="datetime-local"
                id="endTime"
                bind:value={endDate}
            />
            <div class="help-text">
                Basis of the time remaining during the exam.
            </div>
        </div>

        <div class="control-group breaks-group">
            <h2>Breaks</h2>
            <div class="help-text">Schedule times use the exam server clock ({hostTimeZone}). Each message appears for 10 seconds during the exam (maximum {MAX_BREAK_MESSAGE_LENGTH} characters).</div>
            {#if invalidStoredBreaks}
                <p role="alert">The stored break schedule is invalid. Reset it before saving; this will remove the invalid schedule.</p>
                <button type="button" onclick={() => { invalidStoredBreaks = false; breakRows = []; }}>Reset invalid break schedule</button>
            {:else}
                {#each breakRows as row, index (row)}
                    <div class="break-row">
                        <div>
                            <label for={`break-time-${index}`}>Break {index + 1} time (HH:mm)</label>
                            <input id={`break-time-${index}`} type="time" required bind:value={row.time} />
                        </div>
                        <div>
                            <label for={`break-message-${index}`}>Break {index + 1} message</label>
                            <input id={`break-message-${index}`} type="text" required aria-describedby={`break-message-limit-${index}`} bind:value={row.message} />
                            <div id={`break-message-limit-${index}`} class="help-text">Maximum {MAX_BREAK_MESSAGE_LENGTH} characters; {row.message.length} entered.</div>
                        </div>
                        <button type="button" aria-label={`Remove break ${index + 1}`} onclick={() => { breakRows = breakRows.filter((_, i) => i !== index); }}>Remove</button>
                    </div>
                {/each}
                <button type="button" onclick={() => { breakRows = [...breakRows, { time: "", message: "" }]; }}>Add break</button>
            {/if}
        </div>

        <div class="control-group">
            <label for="theme">Theme</label>
            <select id="theme" bind:value={examState.theme}>
                <option value="dark">Dark Theme (Default)</option>
                <option value="light">Light Theme (Gold/Blue)</option>
            </select>
        </div>

        <div class="control-group">
            <label for="backgroundType">Pre-exam Countdown Background</label>
            <select
                id="backgroundType"
                value={examState.backgroundType}
                onchange={(event) =>
                    setBackgroundType(
                        (event.currentTarget as HTMLSelectElement)
                            .value as ExamState["backgroundType"],
                    )}
            >
                <option value="image">Image Upload</option>
                <option value="video">Video Link</option>
            </select>

            {#if examState.backgroundType === "image"}
                <div class="input-row background-source-row">
                    <input
                        type="text"
                        aria-label="Uploaded image path"
                        value={examState.backgroundUrl}
                        placeholder="No image uploaded"
                        readonly
                    />
                    <input
                        type="file"
                        aria-label="Upload countdown background image"
                        accept="image/gif,image/jpeg,image/png,image/webp"
                        onchange={(e) => uploadFile(e, "backgroundUrl")}
                    />
                </div>
                <div class="help-text">
                    Upload a JPG, PNG, GIF, or WebP image.
                </div>
            {:else}
                <input
                    type="text"
                    id="backgroundUrl"
                    bind:value={examState.backgroundUrl}
                    placeholder="https://example.com/countdown.mp4"
                />
                <div class="help-text">
                    Enter a direct browser-playable video URL, such as an MP4 or
                    WebM link.
                </div>
            {/if}
        </div>

        <div class="control-group">
            <label for="audioUrl">Countdown Audio (Upload or Link)</label>
            <div class="input-row">
                <input
                    type="text"
                    id="audioUrl"
                    bind:value={examState.audioUrl}
                    placeholder="https://example.com/music.mp3 or video.mp4"
                />
                <input
                    type="file"
                    aria-label="Upload countdown audio or video"
                    accept="audio/*,video/*"
                    onchange={(e) => uploadFile(e, "audioUrl")}
                    style="max-width: 200px;"
                />
            </div>
            <div class="help-text">
                Video sources are supported; only their audio track is played.
            </div>
        </div>

        <div class="editor-group preexam-editor">
            <label for="preExamInstructions">Pre-exam Instructions</label>
            <textarea
                id="preExamInstructions"
                bind:value={examState.preExamInstructions}
                rows="8"
                placeholder="# Pre-exam Instructions..."
            ></textarea>
            <div class="help-text">
                Displayed in the transparent panel beside the pre-exam
                countdown. Supports Markdown and math.
            </div>
        </div>

        <div class="editor-grid exam-content-editors">
            <div class="editor-group">
                <label for="generalInstructions">General Instructions</label>
                <textarea
                    id="generalInstructions"
                    bind:value={examState.generalInstructions}
                    rows="15"
                    placeholder="# General Instructions..."
                ></textarea>
            </div>

            <div class="editor-group">
                <label for="clarifications">Clarifications</label>
                <textarea
                    id="clarifications"
                    bind:value={examState.clarifications}
                    rows="15"
                    placeholder="# Clarifications..."
                ></textarea>
            </div>
        </div>
        <div class="help-text">
            Both fields support Markdown. Use $...$ for inline math and $$...$$
            for block math.
        </div>
        <div class="help-text">
            Clarifications rotate every 10 seconds in groups of eight non-empty
            lines. Put <code>---</code> on its own line to start a new slide.
        </div>

        <div class="button-row">
            <button
                onclick={() =>
                    save().then((saved) => {
                        if (saved) alert("Saved!");
                    })}
                class="save-btn">Save</button
            >
            <button onclick={refreshSync} class="sync-btn"
                >Save & Refresh Sync</button
            >
        </div>
    </div>
</div>

<style>
    .break-row {
        display: flex;
        flex-wrap: wrap;
        align-items: end;
        gap: 0.75rem;
        margin: 1rem 0;
    }
    .break-row input[type="text"] { max-width: 28rem; }
    .break-row input[type="time"] {
        padding: 0.5rem;
        background: #0d1117;
        color: white;
        border: 1px solid var(--border-color);
        border-radius: 6px;
        font-size: 1rem;
    }
    .admin-container {
        padding: 2rem;
        max-width: 900px;
        margin: 0 auto;
    }

    h1 {
        margin-bottom: 2rem;
        border-bottom: 1px solid var(--border-color);
        padding-bottom: 1rem;
    }

    .card {
        background: var(--secondary-bg);
        padding: 2rem;
        border-radius: 8px;
        border: 1px solid var(--border-color);
    }

    .control-group {
        margin-bottom: 1.5rem;
    }

    .background-source-row {
        margin-top: 0.75rem;
    }

    .background-source-row input[type="file"] {
        max-width: 260px;
    }

    label {
        display: block;
        margin-bottom: 0.5rem;
        font-weight: 600;
        color: var(--text-color);
    }

    select,
    input[type="datetime-local"],
    input[type="text"] {
        padding: 0.5rem;
        background: #0d1117;
        border: 1px solid var(--border-color);
        color: white;
        border-radius: 6px;
        font-size: 1rem;
        width: 100%;
        max-width: 300px;
    }

    textarea {
        width: 100%;
        font-family: "SFMono-Regular", Consolas, "Liberation Mono", Menlo,
            monospace;
        background: #0d1117;
        color: #c9d1d9;
        border: 1px solid var(--border-color);
        padding: 1rem;
        border-radius: 6px;
        font-size: 0.9rem;
        resize: vertical;
        box-sizing: border-box;
    }

    .editor-grid {
        display: grid;
        grid-template-columns: repeat(2, minmax(0, 1fr));
        gap: 1.5rem;
    }

    .preexam-editor {
        margin-bottom: 1.5rem;
    }

    @media (max-width: 720px) {
        .editor-grid {
            grid-template-columns: 1fr;
        }
    }

    .help-text {
        font-size: 0.8rem;
        opacity: 0.6;
        margin-top: 0.5rem;
    }

    .save-btn {
        background: var(--accent-color);
        color: #0d1117;
        font-weight: 700;
        border: none;
        padding: 0.75rem 1.5rem;
        border-radius: 6px;
        cursor: pointer;
        font-size: 1rem;
        margin-top: 1rem;
        transition: opacity 0.2s;
    }

    .save-btn:hover {
        opacity: 0.9;
    }
</style>
