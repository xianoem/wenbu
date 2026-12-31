#include "Runner.hpp"

#include <algorithm>
#include <array>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cwctype>
#include <list>
#include <mutex>
#include <optional>
#include <stdexcept>
#include <thread>

#include "CleanPlan.hpp"
#include "Fonts.hpp"
#include "MaskRefine.hpp"
#include "PillowResize.hpp"

namespace engine {

namespace {

// Readings whose mean token log-probability is below this are often wrong in a character.
constexpr double sureConfidence = -0.25;
constexpr auto translationPoll = std::chrono::milliseconds(50);

struct Stopped : std::runtime_error {
    Stopped() : std::runtime_error("The run was cancelled.") {}
};

std::wstring extensionOf(const std::filesystem::path& file) {
    std::wstring extension = file.extension().wstring();

    std::transform(extension.begin(), extension.end(), extension.begin(), [](wchar_t c) { return static_cast<wchar_t>(std::towlower(c)); });

    return extension;
}

PageFormat formatOf(const RunSettings& settings, const std::filesystem::path& source) {
    switch (settings.format) {
    case OutputFormat::Jpeg:
        return PageFormat::Jpeg;
    case OutputFormat::Webp:
        return PageFormat::Webp;
    case OutputFormat::Png:
        return PageFormat::Png;
    case OutputFormat::Source:
        break;
    }

    const std::wstring extension = extensionOf(source);

    if (extension == L".jpg" || extension == L".jpeg") {
        return PageFormat::Jpeg;
    }

    return extension == L".webp" ? PageFormat::Webp : PageFormat::Png;
}

// TextBlock.direction for 'auto': the largest line decides, taller than wide reads vertically.
bool verticalFor(const FoundBlock& found, const std::string& target) {
    if (lettersHorizontally(target)) {
        return false;
    }

    int largest = 0;
    bool vertical = false;

    for (const Line& line : found.block.lines) {
        int minX = line.pts[0].x;
        int maxX = minX;
        int minY = line.pts[0].y;
        int maxY = minY;

        for (const auto& point : line.pts) {
            minX = std::min(minX, point.x);
            maxX = std::max(maxX, point.x);
            minY = std::min(minY, point.y);
            maxY = std::max(maxY, point.y);
        }

        const int width = maxX - minX;
        const int height = maxY - minY;

        if (width * height > largest) {
            largest = width * height;
            vertical = height > 0 && static_cast<double>(width) / height < 1;
        }
    }

    return vertical;
}

// keep_original: a page without text is copied, or saved in the output format.
void keepOriginal(const RunPage& page, const RunSettings& settings) {
    if (extensionOf(page.source) == extensionOf(page.output)) {
        std::filesystem::create_directories(page.output.parent_path());
        std::filesystem::copy_file(page.source, page.output, std::filesystem::copy_options::overwrite_existing);

        return;
    }

    savePage(page.output, readPage(page.source), formatOf(settings, page.source), settings.quality);
}

std::array<double, 4> boxOf(const FoundBlock& found) {
    const auto [x1, y1, x2, y2] = found.block.xyxy;

    return {static_cast<double>(x1), static_cast<double>(y1), static_cast<double>(x2), static_cast<double>(y2)};
}

std::vector<CleanBlock> fillBlocks(const std::vector<FoundBlock>& found, const std::vector<uint8_t>& mask,
                                   const std::vector<std::array<double, 4>>& boxes, const CleanPage& page) {
    const std::vector<std::array<double, 4>> reach = textReach(mask, page.rgb.width, page.rgb.height, boxes);
    std::vector<CleanBlock> cleaning;

    for (size_t index = 0; index < found.size(); index++) {
        CleanBlock block;

        block.box = boxes[index];
        block.reach = reach[index];
        block.fill = holdsBlock(page, boxes[index]);
        block.fg = found[index].colours.fg;
        block.bg = found[index].colours.bg;
        cleaning.push_back(block);
    }

    return cleaning;
}

std::string firstLine(const std::string& message) {
    return message.substr(0, message.find('\n'));
}

PageTexts textsOf(const std::vector<FoundBlock>& blocks) {
    PageTexts texts;

    for (size_t index = 0; index < blocks.size(); index++) {
        const FoundBlock& block = blocks[index];

        texts.texts.push_back(block.text);
        texts.panels.push_back(block.block.panel);

        if (block.reading.confidence < sureConfidence || block.reading.capped || block.reading.repeated) {
            texts.unsure.push_back(static_cast<int>(index));
        }
    }

    return texts;
}

bool answered(const std::future<std::vector<std::string>>& translations) {
    return translations.wait_for(std::chrono::seconds(0)) == std::future_status::ready;
}

}

PagePatch::PagePatch(const Rgb& original, const Rgb& cleaned) {
    const size_t pixels = static_cast<size_t>(original.width) * original.height;
    const auto differs = [&](size_t pixel) {
        return !std::equal(&original.data[pixel * 3], &original.data[pixel * 3] + 3, &cleaned.data[pixel * 3]);
    };

    for (size_t pixel = 0; pixel < pixels; pixel++) {
        if (!differs(pixel)) {
            continue;
        }

        const size_t start = pixel;

        while (pixel < pixels && differs(pixel)) {
            pixel++;
        }

        runs_.push_back({start, pixel - start});
        pixels_.insert(pixels_.end(), cleaned.data.begin() + static_cast<std::ptrdiff_t>(start * 3),
                       cleaned.data.begin() + static_cast<std::ptrdiff_t>(pixel * 3));
    }
}

void PagePatch::apply(Rgb& page) const {
    auto from = pixels_.begin();

    for (const Run& run : runs_) {
        const auto bytes = static_cast<std::ptrdiff_t>(run.length * 3);

        std::copy(from, from + bytes, page.data.begin() + static_cast<std::ptrdiff_t>(run.start * 3));
        from += bytes;
    }
}

SparseGrey::SparseGrey(const Grey& mask) : width_(mask.width), height_(mask.height) {
    for (size_t pixel = 0; pixel < mask.data.size(); pixel++) {
        const size_t start = pixel;

        while (pixel < mask.data.size() && mask.data[pixel] != 0) {
            pixel++;
        }

        if (pixel > start) {
            runs_.push_back({start, pixel - start});
            pixels_.insert(pixels_.end(), mask.data.begin() + static_cast<std::ptrdiff_t>(start),
                           mask.data.begin() + static_cast<std::ptrdiff_t>(pixel));
        }
    }
}

Grey SparseGrey::grey() const {
    Grey mask{width_, height_, std::vector<uint8_t>(static_cast<size_t>(width_) * height_, 0)};
    auto from = pixels_.begin();

    for (const Run& run : runs_) {
        const auto length = static_cast<std::ptrdiff_t>(run.length);

        std::copy(from, from + length, mask.data.begin() + static_cast<std::ptrdiff_t>(run.start));
        from += length;
    }

    return mask;
}

Step nextStep(const WorkLeft& work) {
    if (work.translated > 0 && work.lettering < letteringAtOnce) {
        return Step::Letter;
    }

    const bool cleans = work.uncleaned > 0 && !work.lost;
    const bool mayClean = cleans && work.cleaning < cleaningAtOnce;

    if (mayClean && work.translatedFirst > 0) {
        return Step::Clean;
    }

    if (work.unread > 0 && !work.lost) {
        return Step::Read;
    }

    if (mayClean) {
        return Step::Clean;
    }

    return cleans || work.translated > 0 || work.waiting > 0 || work.busy > 0 ? Step::Wait : Step::Finish;
}

void keepUntranslated(Rgb& page, const Rgb& original, const std::vector<std::array<double, 4>>& reaches,
                      const std::vector<std::string>& translations) {
    const auto translatedAt = [&](int x, int y) {
        for (size_t at = 0; at < reaches.size(); at++) {
            const auto [x1, y1, x2, y2] = reaches[at];

            if (!translations[at].empty() && x >= std::floor(x1) && x < std::ceil(x2) && y >= std::floor(y1) && y < std::ceil(y2)) {
                return true;
            }
        }

        return false;
    };

    for (size_t at = 0; at < reaches.size(); at++) {
        if (!translations[at].empty()) {
            continue;
        }

        const auto [x1, y1, x2, y2] = reaches[at];
        const int right = std::min(page.width, static_cast<int>(std::ceil(x2)));
        const int bottom = std::min(page.height, static_cast<int>(std::ceil(y2)));

        for (int y = std::max(0, static_cast<int>(std::floor(y1))); y < bottom; y++) {
            for (int x = std::max(0, static_cast<int>(std::floor(x1))); x < right; x++) {
                if (!translatedAt(x, y)) {
                    const size_t pixel = (static_cast<size_t>(y) * page.width + x) * 3;

                    std::copy_n(&original.data[pixel], 3, &page.data[pixel]);
                }
            }
        }
    }
}

// A page that waits to be cleaned.
struct Runner::ReadPage {
    size_t index = 0;
    std::vector<FoundBlock> blocks;
    SparseGrey rawMask;
    std::vector<std::array<cv::Point, 4>> lines;
    std::future<std::vector<std::string>> translations;
};

// A page that waits for its translation.
struct Runner::CleanedPage {
    size_t index = 0;
    std::vector<FoundBlock> blocks;
    // Where each block's text lies on the page.
    std::vector<std::array<double, 4>> reaches;
    PagePatch cleaned;
    std::future<std::vector<std::string>> translations;
};

RunSettings runSettingsOf(const Json& options) {
    RunSettings settings;
    const auto number = [&](const char* key, int fallback) {
        const auto found = options.find(key);

        return found != options.end() && found->is_number() ? static_cast<int>(found->get<double>()) : fallback;
    };
    const auto text = [&](const char* key) {
        const auto found = options.find(key);

        return found != options.end() && found->is_string() ? found->get<std::string>() : std::string();
    };
    const std::string format = text("output_format");

    settings.target = text("target_language").empty() ? "ENG" : text("target_language");
    settings.inpaintingSize = number("inpainting_size", 2048);
    settings.wholePage = text("inpainting") == "page";
    settings.quality = number("output_quality", 95);
    settings.pagesAhead = std::max(1, number("pages_ahead", 3));
    settings.letter = letterOptionsOf(options);

    // with_font: in a run, an installed font takes the place of the font folder; the editor only uses the
    // fonts its blocks name.
    if (!settings.letter.fontFamily.empty()) {
        settings.letter.fontDir = resolveFont(settings.letter.fontFamily, settings.letter.fontCache);
    }

    settings.screenAi = pathOf(text("screen_ai"));

    if (format == "jpeg") {
        settings.format = OutputFormat::Jpeg;
    } else if (format == "webp") {
        settings.format = OutputFormat::Webp;
    } else if (format == "source") {
        settings.format = OutputFormat::Source;
    }

    return settings;
}

Runner::Runner(Scanner& scanner, Inpainter& inpainter, Lettering& lettering)
    : scanner_(scanner), inpainter_(inpainter), lettering_(lettering) {}

RunResult Runner::run(const std::vector<RunPage>& pages, const RunSettings& settings, const RunReport& report,
                      const Translate& translate, const std::atomic<bool>& stop) {
    const auto started = std::chrono::steady_clock::now();
    std::mutex finding;
    std::atomic<int> done{0};
    std::atomic<int> failed{0};

    // Guards what is left to do.
    std::mutex work;
    std::condition_variable changed;
    std::list<ReadPage> uncleaned;
    std::list<CleanedPage> cleaned;
    WorkLeft left{.unread = pages.size()};
    size_t reading = 0;
    bool allRead = false;

    const auto checkStop = [&] {
        if (stop) {
            throw Stopped();
        }
    };

    const auto stage = [&](size_t index, const char* name) {
        checkStop();
        report({{"event", "stage"}, {"page", index}, {"stage", name}});
    };

    // The page with its text sent for translation, or nothing when it has no text and is done.
    const auto read = [&](size_t index) -> std::optional<ReadPage> {
        const RunPage& page = pages[index];

        report({{"event", "page-started"}, {"page", index}});
        stage(index, "detecting");

        const PageWithAlpha source = readPageWithAlpha(page.source);
        // The detector's filter and the panels need no model, so they run before the page's turn.
        const PreparedPage prepared = Scanner::prepare(source.rgb);
        FoundText found;

        prepared.features.wait();

        {
            std::scoped_lock guard(finding);

            stage(index, "reading");
            found = scanner_.findText(prepared, settings.target, settings.screenAi);
        }

        checkStop();

        if (found.blocks.empty()) {
            keepOriginal(page, settings);

            return std::nullopt;
        }

        ReadPage ready;

        ready.index = index;
        ready.rawMask = SparseGrey(found.rawMask);
        ready.lines = std::move(found.lines);
        ready.translations = translate(static_cast<int>(index), textsOf(found.blocks));
        ready.blocks = std::move(found.blocks);
        stage(index, "translating");

        return ready;
    };

    const auto clean = [&](ReadPage& page) {
        CleanedPage ready;

        ready.index = page.index;
        stage(page.index, "cleaning");

        const Rgb original = readPageWithAlpha(pages[page.index].source).rgb;
        const std::vector<uint8_t> mask = refineMask(original, page.rawMask.grey(), page.lines);
        const CleanPage paper(original);
        std::vector<std::array<double, 4>> boxes;

        for (const FoundBlock& block : page.blocks) {
            boxes.push_back(boxOf(block));
        }

        const std::vector<CleanBlock> blocks = fillBlocks(page.blocks, mask, boxes, paper);
        const Rgb result = cleanPage(paper, mask, blocks, [&](const Rgb& image, const std::vector<uint8_t>& holes) {
            return inpainter_.inpaint(image, holes, {settings.inpaintingSize, settings.wholePage});
        });

        for (const CleanBlock& block : blocks) {
            ready.reaches.push_back(block.reach.value_or(block.box));
        }

        ready.cleaned = PagePatch(original, result);
        ready.blocks = std::move(page.blocks);
        ready.translations = std::move(page.translations);
        stage(page.index, "translating");

        return ready;
    };

    const auto letterAndSave = [&](CleanedPage& ready) {
        const RunPage& page = pages[ready.index];
        const std::vector<std::string> translations = ready.translations.get();

        if (translations.size() != ready.blocks.size()) {
            throw std::runtime_error("Expected " + std::to_string(ready.blocks.size()) + " translations, got " +
                                     std::to_string(translations.size()) + ".");
        }

        stage(ready.index, "lettering");

        const PageWithAlpha read = readPageWithAlpha(page.source);
        Rgb cleaned = read.rgb;

        ready.cleaned.apply(cleaned);
        keepUntranslated(cleaned, read.rgb, ready.reaches, translations);

        std::vector<LetterBlock> blocks;

        for (size_t at = 0; at < ready.blocks.size(); at++) {
            const FoundBlock& block = ready.blocks[at];
            LetterBlock letter;

            for (size_t i = 0; i < 4; i++) {
                letter.region.xyxy[i] = block.block.xyxy[i];
            }

            letter.region.text = block.reading.text;
            letter.region.translation = translations[at];
            letter.region.vertical = verticalFor(block, settings.target);
            letter.region.angle = block.block.angle;
            letter.sourceSize = block.block.fontSize;
            letter.fg = block.colours.fg;
            letter.bg = block.colours.bg;
            blocks.push_back(letter);
        }

        const Rgb lettered = lettering_.render(cleaned, read.rgb, blocks, settings.letter);

        if (read.original) {
            saveRgba(page.output, restoredAlpha(*read.original, lettered), formatOf(settings, page.source), settings.quality);
        } else {
            savePage(page.output, lettered, formatOf(settings, page.source), settings.quality);
        }

        return static_cast<int>(translations.size());
    };

    const auto finished = [&](size_t index, int regions) {
        done++;
        report({{"event", "page-done"}, {"page", index}, {"regions", regions}});
    };

    // Runs one page's work and reports the page failed when it throws.
    const auto attempt = [&](size_t index, const std::function<void()>& run) {
        try {
            run();
        } catch (const std::exception& error) {
            if (stop) {
                return;
            }

            if (lostDevice(error)) {
                std::scoped_lock guard(work);

                left.lost = true;
            }

            failed++;
            report({{"event", "page-failed"}, {"page", index}, {"message", firstLine(error.what())}});
        }
    };

    const auto worker = [&] {
        std::unique_lock guard(work);
        // Runs a page's work with the lock released.
        const auto unlocked = [&](size_t index, const std::function<void()>& run) {
            left.busy++;
            guard.unlock();
            attempt(index, run);
            guard.lock();
            left.busy--;
        };

        while (!stop) {
            const auto isAnswered = [](const auto& page) { return answered(page.translations); };
            const auto translated = std::find_if(cleaned.begin(), cleaned.end(), isAnswered);
            const auto translatedFirst = std::find_if(uncleaned.begin(), uncleaned.end(), isAnswered);

            left.uncleaned = uncleaned.size();
            left.translatedFirst = translatedFirst == uncleaned.end() ? 0 : 1;
            left.translated = translated == cleaned.end() ? 0 : 1;
            left.waiting = cleaned.size() - left.translated;

            const Step step = nextStep(left);

            if (step == Step::Finish) {
                break;
            }

            if (step == Step::Wait) {
                changed.wait_for(guard, translationPoll);

                continue;
            }

            if (step == Step::Letter) {
                std::list<CleanedPage> taken;

                taken.splice(taken.begin(), cleaned, translated);
                left.lettering++;
                unlocked(taken.front().index, [&] { finished(taken.front().index, letterAndSave(taken.front())); });
                left.lettering--;
            } else if (step == Step::Clean) {
                std::list<ReadPage> taken;

                taken.splice(taken.begin(), uncleaned, translatedFirst == uncleaned.end() ? uncleaned.begin() : translatedFirst);
                left.cleaning++;
                unlocked(taken.front().index, [&] {
                    CleanedPage ready = clean(taken.front());
                    std::scoped_lock add(work);

                    cleaned.push_back(std::move(ready));
                });
                left.cleaning--;
            } else {
                const size_t index = pages.size() - left.unread;

                left.unread--;
                reading++;
                unlocked(index, [&] {
                    std::optional<ReadPage> ready = read(index);

                    if (!ready) {
                        finished(index, 0);

                        return;
                    }

                    std::scoped_lock add(work);

                    uncleaned.push_back(std::move(*ready));
                });
                reading--;

                // The last page read lets core translate the book, even when pages failed or were never started.
                if (!allRead && !stop && reading == 0 && (left.unread == 0 || left.lost)) {
                    allRead = true;
                    report({{"event", "pages-read"}});
                }
            }

            changed.notify_all();
        }
    };

    std::vector<std::thread> workers;
    // One page more than can be cleaned is lettered while the rest are cleaned.
    const size_t count = std::min(pages.size(), static_cast<size_t>(std::max(settings.pagesAhead, cleaningAtOnce + 1)));

    for (size_t i = 0; i < count; i++) {
        workers.emplace_back(worker);
    }

    for (std::thread& thread : workers) {
        thread.join();
    }

    return {done, failed, std::chrono::duration<double>(std::chrono::steady_clock::now() - started).count(), left.lost};
}

}
