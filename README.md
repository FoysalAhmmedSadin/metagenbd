# MetaGen BD

**MetaGen BD** is a browser-based AI metadata generator for stock contributors. It helps prepare titles, descriptions, keywords, and categories for images, vectors, and videos using the Google Gemini API.

## Live website

Once GitHub Pages is enabled, the project site will be available at:

https://foysalahmmedsadin.github.io/metadetagenbd/

## Features

- Generate stock-ready titles, descriptions, keywords, and categories with Google Gemini.
- Process image, vector, and video files.
- Add files by browsing, drag-and-drop, or clipboard paste.
- Process large batches through a rolling queue (up to 10 files concurrently).
- Select stock-platform metadata formats, including Adobe Stock, Shutterstock, Magnific, Vecteezy, Depositphotos, 123RF, Dreamstime, and a general format.
- Review and edit generated metadata before export.
- Export metadata as CSV or TXT.
- Image-to-Prompt mode for generating prompts from visual references.
- Gemini Auto Model support and model selection.
- Local usage indicators and quota-aware pause/resume handling.

## Getting started

1. Open the website.
2. Create a Gemini API key in [Google AI Studio](https://aistudio.google.com/app/apikey).
3. Open **API Key Settings** and paste your key. It is saved in your browser for future visits.
4. Select a target stock platform and add image, vector, or video files.
5. Select **Process All**, review the generated metadata, and export CSV/TXT files.

## Privacy and API-key handling

- The application is designed to run as a static client-side website.
- Your Gemini API key is stored in your browser local storage, with an IndexedDB backup.
- Files and generation requests are sent directly from your browser to Google Gemini API using your own key.
- The included app does not provide a server-side account system or database for storing user files, API keys, or generated metadata.
- Treat your Gemini API key as a secret and avoid using it on shared or public devices.

## Deployment

This repository is intended to host the prebuilt static website at its root, so no build step is required for GitHub Pages.

1. Upload the production website files to the main branch.
2. In GitHub, open **Settings → Pages**.
3. Under **Build and deployment**, choose **Deploy from a branch**.
4. Select branch **main** and folder **/(root)**, then save.
5. Wait for the Pages deployment to finish.

The assets/ directory and index.html use relative paths, suitable for a GitHub Pages project site.

## Technology

- React
- TypeScript
- Tailwind CSS
- Google Gemini API
- Static HTML, CSS, and JavaScript production bundle

## Repository structure

    .
    ├── assets/
    │   ├── index-*.css
    │   └── index-*.js
    ├── index.html
    ├── .nojekyll
    └── README.md

## Notes

- A Gemini API key is required for AI generation.
- Gemini usage is subject to Google model availability, quotas, and terms.
- The supplied build is English-language.
- This repository is intended to contain the compiled website; the original development source is in the supplied project archive.

## License

No license was included in the supplied project archive. All rights remain with the respective rights holders unless a license is added by the project owner.