// A folder run: every page is read first, so core can translate the whole book while the pages are cleaned
// with LaMa over the refined mask. A page is lettered and saved once it is cleaned and translated. GPU work
// takes turns on the GPU thread.
#pragma once

#include <atomic>
#include <filesystem>
#include <functional>
#include <future>
#include <string>
#include <vector>

#include "Inpaint.hpp"
#include "Lettering.hpp"
#include "Protocol.hpp"
#include "Scanner.hpp"

namespace engine {

enum class OutputFormat { Png, Jpeg, Webp, Source };

struct RunSettings {
    std::string target = "ENG";
    int inpaintingSize = 2048;
    bool wholePage = false;
    OutputFormat format = OutputFormat::Png;
    int quality = 95;
    int pagesAhead = 3;
    LetterOptions letter;
    // Screen AI's folder, for a second reading of blocks the reader could not finish; empty without it.
    std::filesystem::path screenAi;
};

RunSettings runSettingsOf(const Json& options);

struct RunPage {
    std::filesystem::path source;
    std::filesystem::path output;
};

struct RunResult {
    int done = 0;
    int failed = 0;
    double seconds = 0;
    // The graphics card was reset, so the pages after that were not started.
    bool lostDevice = false;
};

// The run's events without the run id: page-started, stage, pages-read, page-done and page-failed.
using RunReport = std::function<void(Json)>;

struct PageTexts {
    std::vector<std::string> texts;
    // The panel each text is in, numbered in reading order.
    std::vector<int> panels;
    // The texts the reader was unsure of, by index.
    std::vector<int> unsure;
};

// Sends a page's texts for translation. The answer holds an error when the translation fails or the run
// stops; throws when the run has stopped already.
using Translate = std::function<std::future<std::vector<std::string>>(int page, const PageTexts& texts)>;

// What cleaning changed on a page, so a page that waits for its translation does not hold its pixels.
class PagePatch {
public:
    PagePatch() = default;
    PagePatch(const Rgb& original, const Rgb& cleaned);

    void apply(Rgb& page) const;
    size_t bytes() const { return pixels_.size(); }

private:
    struct Run {
        size_t start;
        size_t length;
    };

    std::vector<Run> runs_;
    std::vector<uint8_t> pixels_;
};

// A mostly empty mask, so a page that waits to be cleaned does not hold it whole.
class SparseGrey {
public:
    SparseGrey() = default;
    explicit SparseGrey(const Grey& mask);

    Grey grey() const;
    size_t bytes() const { return pixels_.size(); }

private:
    struct Run {
        size_t start;
        size_t length;
    };

    int width_ = 0;
    int height_ = 0;
    std::vector<Run> runs_;
    std::vector<uint8_t> pixels_;
};

// LaMa crops take turns on the GPU, so a third page plans its cleaning on the CPU meanwhile.
constexpr int cleaningAtOnce = 3;
// Lettering holds a page at several times its size.
constexpr int letteringAtOnce = 3;

enum class Step { Letter, Read, Clean, Wait, Finish };

// How many pages stand where in a run.
struct WorkLeft {
    size_t unread = 0;
    size_t uncleaned = 0;
    // Those of them whose translation is there already, as an earlier chapter's is.
    size_t translatedFirst = 0;
    // Cleaned pages with their translation, and those still without.
    size_t translated = 0;
    size_t waiting = 0;
    // Pages being worked on, and how many of them are cleaned or lettered.
    size_t busy = 0;
    int cleaning = 0;
    int lettering = 0;
    // The graphics card was reset, so nothing that needs it can start.
    bool lost = false;
};

// What a free worker does next.
Step nextStep(const WorkLeft& work);

// Puts the original pixels back where a block has no translation, except where they belong to one that has.
void keepUntranslated(Rgb& page, const Rgb& original, const std::vector<std::array<double, 4>>& reaches,
                      const std::vector<std::string>& translations);

class Runner {
public:
    Runner(Scanner& scanner, Inpainter& inpainter, Lettering& lettering);

    // Pages not started once `stop` is set are skipped.
    RunResult run(const std::vector<RunPage>& pages, const RunSettings& settings, const RunReport& report,
                  const Translate& translate, const std::atomic<bool>& stop);

private:
    struct ReadPage;
    struct CleanedPage;

    Scanner& scanner_;
    Inpainter& inpainter_;
    Lettering& lettering_;
};

}
