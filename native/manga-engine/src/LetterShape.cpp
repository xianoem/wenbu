#include "LetterShape.hpp"

#include <algorithm>
#include <cmath>
#include <limits>
#include <numeric>
#include <set>

#include <opencv2/imgproc.hpp>

#include "LetterGeometry.hpp"

namespace engine {

namespace {

constexpr double infinity = std::numeric_limits<double>::infinity();
// The part of a line's height above and below its letters, which may cross the bubble's edge.
constexpr double lineMargin = 0.12;
constexpr double shortLineCost = 0.15;
constexpr double weakEndCost = 0.12;
constexpr double pauseGain = 0.08;
constexpr size_t shortWord = 4;
constexpr size_t compoundPart = 3;
constexpr size_t shortestCut = 6;
constexpr size_t longWord = 8;
constexpr double cutCost = 0.5;
// Cutting words must make text below the readable size at least this much larger, and less when it is far below.
constexpr double cutGain = 1.25;
constexpr double smallGain = 1.08;
constexpr double smallPart = 0.75;
constexpr double sizeSpread = 1.6;
constexpr double largestShout = 2;

// Words an English line should not end with.
const std::set<Text> weakEnds = {U"A",    U"AN",  U"THE", U"OF",    U"TO", U"IN",  U"ON",   U"AT", U"FOR", U"AND", U"OR", U"BUT", U"MY",
                                 U"YOUR", U"HIS", U"HER", U"THEIR", U"I",  U"I'M", U"I'LL", U"IS", U"ARE", U"SO",  U"IF", U"OUR", U"WITH"};

// Consonants said together, which stay on one side of a cut.
const std::set<Text> onsets = {U"BL", U"BR", U"CH", U"CL", U"CR", U"DR", U"FL", U"FR", U"GH", U"GL", U"GR", U"KN", U"PH", U"PL",
                               U"PR", U"SC", U"SH", U"SK", U"SL", U"SM", U"SN", U"SP", U"ST", U"SW", U"TH", U"TR", U"TW", U"WH", U"WR"};

const std::set<Text> honorifics = {U"SAN", U"KUN", U"CHAN", U"SAMA", U"SENPAI", U"SENSEI", U"DONO", U"TAN", U"NEE", U"NII"};

Text uppercased(const Text& word) {
    Text upper = word;

    std::transform(upper.begin(), upper.end(), upper.begin(), [](char32_t c) { return c >= U'a' && c <= U'z' ? c - 32 : c; });

    return upper;
}

bool endsWithPause(const Text& word) {
    return !word.empty() && Text(U",.!?…").find(word.back()) != Text::npos;
}

bool endsWithDots(const Text& text, size_t end) {
    return (end >= 1 && text[end - 1] == U'…') || (end >= 3 && text.compare(end - 3, 3, U"...") == 0);
}

struct Piece {
    Text text;
    // Part of the word before it, so they share a line without a space.
    bool joined = false;
    // The word is cut when a line ends here, which draws a hyphen unless it ends in one or dots follow.
    bool cut = false;
    bool hyphen = false;
};

bool startsWithHonorific(const Text& text) {
    const auto end = std::find_if_not(text.begin(), text.end(), [](char32_t c) { return (c >= U'a' && c <= U'z') || (c >= U'A' && c <= U'Z'); });

    return honorifics.contains(uppercased(Text(text.begin(), end)));
}

// Splits a word after a compound's hyphen and after dots in its middle.
void addWord(std::vector<Piece>& pieces, const Text& word) {
    size_t start = 0;
    const auto isLetter = [](char32_t c) { return c != U'-' && c != U'.' && c != U'…' && c != U'!' && c != U'?'; };

    for (size_t at = 1; at + 1 < word.size() && !styledRunAtStart(word); at++) {
        const bool compound = word[at - 1] == U'-' && at - start > compoundPart && word.size() - at >= compoundPart && !startsWithHonorific(word.substr(at));

        if (isLetter(word[at]) && (compound || endsWithDots(word, at))) {
            pieces.push_back({word.substr(start, at - start), start > 0});
            start = at;
        }
    }

    pieces.push_back({word.substr(start), start > 0});
}

std::vector<Piece> piecesOf(const Text& text) {
    std::vector<Text> tokens;
    std::vector<Piece> pieces;

    for (const auto& [token, styled] : tokenizeStyledText(text, false)) {
        tokens.push_back(token);
    }

    for (const Text& word : glueTrailingPunctuation(tokens, false)) {
        addWord(pieces, word);
    }

    return pieces;
}

bool english(const Text& word) {
    return std::all_of(word.begin(), word.end(),
                       [](char32_t c) { return c < 0x80 || (c >= U'‘' && c <= U'…') || c == U'♥' || c == U'♡'; });
}

// Splits words where a line may cut them: between syllables, and before trailing dots.
std::vector<Piece> withCuts(const std::vector<Piece>& pieces) {
    std::vector<Piece> cut;

    for (const Piece& piece : pieces) {
        if (styledRunAtStart(piece.text)) {
            cut.push_back(piece);

            continue;
        }

        std::vector<size_t> cuts = syllableCuts(piece.text);

        if (cuts.empty() && !english(piece.text)) {
            if (const auto halves = tryHyphenateWord(piece.text, longWord, [](const Text&) { return true; })) {
                cuts.push_back(halves->front().size() - (piece.text[halves->front().size() - 1] == U'-' ? 0 : 1));
            }
        }

        const size_t letters = piece.text.find_last_not_of(U".…");

        if (letters != Text::npos && letters > 0 && endsWithDots(piece.text, piece.text.size())) {
            cuts.push_back(letters + 1);
        }

        size_t start = 0;

        for (const size_t at : cuts) {
            const bool hyphen = piece.text[at - 1] != U'-' && at != letters + 1;

            cut.push_back({piece.text.substr(start, at - start), start > 0 || piece.joined, true, hyphen});
            start = at;
        }

        cut.push_back({piece.text.substr(start), start > 0 || piece.joined});
    }

    return cut;
}

struct Broken {
    std::vector<Text> lines;
    double cost = infinity;
};

class Breaker {
public:
    Breaker(const Room& room, std::vector<Piece> pieces, const std::function<double(const Text&)>& width, double lineHeight)
        : room_(room), pieces_(std::move(pieces)), lineHeight_(lineHeight) {
        const double space = width(U" ");

        hyphen_ = width(U"-");

        for (size_t i = 0; i < pieces_.size(); i++) {
            widths_.push_back(width(pieces_[i].text));
            gaps_.push_back(spaced(i) ? space : 0);
        }

        double area = 0;
        double moment = 0;

        for (size_t row = 0; row < room.widths.size(); row++) {
            area += room.widths[row];
            moment += room.widths[row] * (static_cast<double>(row) + 0.5);
        }

        middle_ = area > 0 ? moment / area : 0;
    }

    std::optional<Broken> best() const {
        Broken best;
        const double height = static_cast<double>(room_.widths.size());

        for (size_t lines = 1; lines <= pieces_.size() && static_cast<double>(lines) * lineHeight_ <= height; lines++) {
            const std::optional<std::vector<double>> rooms = lineRooms(lines);

            if (!rooms) {
                continue;
            }

            Broken tried = broken(*rooms, best.cost);

            if (tried.cost < best.cost) {
                best = std::move(tried);
            }
        }

        return best.lines.empty() ? std::nullopt : std::optional(best);
    }

    // Where the text's middle goes: the middle of the room's area.
    double middle() const { return middle_; }

private:
    bool spaced(size_t index) const {
        return index > 0 && !pieces_[index].joined && needsSpaceBetween(pieces_[index - 1].text, pieces_[index].text, false);
    }

    std::optional<std::vector<double>> lineRooms(size_t lines) const {
        const double top = middle_ - static_cast<double>(lines) * lineHeight_ / 2;
        std::vector<double> rooms;

        for (size_t line = 0; line < lines; line++) {
            const double from = top + (static_cast<double>(line) + lineMargin) * lineHeight_;
            const double to = top + (static_cast<double>(line) + 1 - lineMargin) * lineHeight_;

            if (from < 0 || to >= static_cast<double>(room_.widths.size())) {
                return std::nullopt;
            }

            rooms.push_back(*std::min_element(room_.widths.begin() + static_cast<std::ptrdiff_t>(from),
                                              room_.widths.begin() + static_cast<std::ptrdiff_t>(to) + 1));
        }

        return rooms;
    }

    // Whether the line would hold only the middle of one word.
    bool cutTwice(size_t start, size_t last) const {
        const auto sameWord = [](const Piece& piece) { return piece.joined; };

        return pieces_[last].hyphen && start > 0 && pieces_[start - 1].hyphen &&
               std::all_of(pieces_.begin() + static_cast<std::ptrdiff_t>(start),
                           pieces_.begin() + static_cast<std::ptrdiff_t>(last) + 1, sameWord);
    }

    double lineCost(size_t start, size_t last, double width, double room, size_t lines) const {
        const Text& end = pieces_[last].text;
        const bool closes = last + 1 == pieces_.size();
        double cost = (room - width) / room * ((room - width) / room);

        if (start == last && lines > 1 && end.size() < shortWord) {
            cost += shortLineCost;
        }

        if (!closes && weakEnds.contains(uppercased(end))) {
            cost += weakEndCost;
        }

        if (pieces_[last].cut) {
            cost += cutCost;
        }

        if (!closes && endsWithPause(end)) {
            cost -= pauseGain;
        }

        return cost;
    }

    // The cheapest breaks into exactly one line per room, by their mean cost.
    Broken broken(const std::vector<double>& rooms, double limit) const {
        const size_t count = pieces_.size();
        const size_t lines = rooms.size();
        std::vector<std::vector<double>> cost(lines + 1, std::vector<double>(count + 1, infinity));
        std::vector<std::vector<size_t>> from(lines + 1, std::vector<size_t>(count + 1, 0));

        cost[0][0] = 0;

        for (size_t line = 0; line < lines; line++) {
            for (size_t start = 0; start < count; start++) {
                double width = 0;

                for (size_t last = start; last < count && cost[line][start] < infinity; last++) {
                    width += widths_[last] + (last > start ? gaps_[last] : 0);

                    if (width > rooms[line]) {
                        break;
                    }

                    const double drawn = width + (pieces_[last].hyphen ? hyphen_ : 0);

                    if (drawn > rooms[line] || cutTwice(start, last)) {
                        continue;
                    }

                    const double total = cost[line][start] + lineCost(start, last, drawn, rooms[line], lines);

                    if (total < cost[line + 1][last + 1]) {
                        cost[line + 1][last + 1] = total;
                        from[line + 1][last + 1] = start;
                    }
                }
            }
        }

        Broken result;

        if (cost[lines][count] / static_cast<double>(lines) >= limit) {
            return result;
        }

        result.cost = cost[lines][count] / static_cast<double>(lines);

        for (size_t line = lines, end = count; line > 0; line--) {
            const size_t start = from[line][end];

            result.lines.insert(result.lines.begin(), textOf(start, end));
            end = start;
        }

        return result;
    }

    Text textOf(size_t start, size_t end) const {
        Text line = pieces_[start].text;

        for (size_t i = start + 1; i < end; i++) {
            line += (spaced(i) ? Text(U" ") : Text()) + pieces_[i].text;
        }

        return pieces_[end - 1].hyphen ? line + U"-" : line;
    }

    const Room& room_;
    std::vector<Piece> pieces_;
    std::vector<double> widths_;
    std::vector<double> gaps_;
    double lineHeight_;
    double hyphen_ = 0;
    double middle_ = 0;
};

std::optional<ShapedLayout> layoutAt(int size, const std::vector<Piece>& pieces, const Room& room, const Measure& measure) {
    const LineMetrics metrics = measure.metrics(size);
    const double measured = -metrics.ascent + metrics.descent + metrics.leading;
    const double lineHeight = measured > 0 ? measured : size * 1.2;
    const auto width = [&](const Text& text) { return measure.width(text, size); };
    const Breaker breaker(room, pieces, width, lineHeight);
    const std::optional<Broken> broken = breaker.best();

    if (!broken) {
        return std::nullopt;
    }

    Layout layout{size, {}, metrics, 0, lineHeight};

    for (const Text& line : broken->lines) {
        layout.lines.push_back({line, width(line)});
        layout.maxLineWidth = std::max(layout.maxLineWidth, layout.lines.back().width);
    }

    return ShapedLayout{layout, breaker.middle()};
}

std::optional<ShapedLayout> largestLayout(const std::vector<Piece>& pieces, const Room& room, const Measure& measure, int smallest,
                                          int largest) {
    std::optional<ShapedLayout> best;
    int low = std::max(1, smallest);
    int high = largest;

    while (low <= high) {
        const int middle = std::midpoint(low, high);

        if (std::optional<ShapedLayout> layout = layoutAt(middle, pieces, room, measure)) {
            best = std::move(layout);
            low = middle + 1;
        } else {
            high = middle - 1;
        }
    }

    return best;
}

// The value in the middle; the smaller of the two for an even count.
template <typename T> T median(std::vector<T> values) {
    const auto middle = values.begin() + static_cast<std::ptrdiff_t>((values.size() - 1) / 2);

    std::nth_element(values.begin(), middle, values.end());

    return *middle;
}

}

std::optional<Room> roomIn(const std::vector<uint8_t>& mask, int width, int height, double padding) {
    const std::optional<std::array<int, 4>> safe = safeArea(mask, width, height, padding);

    if (!safe) {
        return std::nullopt;
    }

    cv::Mat padded = cv::Mat::zeros(height + 2, width + 2, CV_8UC1);

    cv::Mat(height, width, CV_8UC1, const_cast<uint8_t*>(mask.data())).copyTo(padded(cv::Rect(1, 1, width, height)));

    cv::Mat distances;

    cv::distanceTransform(padded, distances, cv::DIST_L2, cv::DIST_MASK_PRECISE);

    const int centre = (*safe)[0] + (*safe)[2] / 2;
    Room room{static_cast<double>(centre), std::vector<double>(static_cast<size_t>(height), 0)};

    for (int y = 0; y < height; y++) {
        const float* row = distances.ptr<float>(y + 1) + 1;
        int reach = 0;

        while (centre - reach >= 0 && centre + reach < width && row[centre - reach] >= padding && row[centre + reach] >= padding) {
            reach++;
        }

        room.widths[static_cast<size_t>(y)] = 2.0 * std::max(0, reach - 1);
    }

    return room;
}

std::vector<size_t> syllableCuts(const Text& word) {
    const Text upper = uppercased(word);
    const auto isLetter = [](char32_t c) { return (c >= U'A' && c <= U'Z') || c == U'\'' || c == U'’'; };
    const auto isVowel = [](char32_t c) { return Text(U"AEIOUY").find(c) != Text::npos; };
    const size_t begin = static_cast<size_t>(std::find_if(upper.begin(), upper.end(), isLetter) - upper.begin());
    const size_t end = upper.size() - static_cast<size_t>(std::find_if(upper.rbegin(), upper.rend(), isLetter) - upper.rbegin());
    std::vector<size_t> cuts;

    if (begin >= end || end - begin < shortestCut) {
        return cuts;
    }

    if (const size_t hyphen = upper.rfind(U'-', end - 1); hyphen != Text::npos && hyphen > begin) {
        return hyphen - begin >= compoundPart && startsWithHonorific(word.substr(hyphen + 1)) ? std::vector<size_t>{hyphen + 1} : cuts;
    }

    if (!std::all_of(upper.begin() + static_cast<std::ptrdiff_t>(begin), upper.begin() + static_cast<std::ptrdiff_t>(end), isLetter)) {
        return cuts;
    }

    // An E that ends a word, alone or as ED or ES, is mostly silent.
    const size_t last = upper[end - 1] == U'D' || upper[end - 1] == U'S' ? end - 1 : end;
    const size_t spoken = upper[last - 1] == U'E' && !isVowel(upper[last - 2]) ? last - 1 : end;

    for (size_t vowel = begin; vowel < spoken; vowel++) {
        size_t next = vowel + 1;

        while (next < spoken && !isVowel(upper[next])) {
            next++;
        }

        if (!isVowel(upper[vowel]) || next == vowel + 1 || next >= spoken) {
            continue;
        }

        const bool together = next - vowel > 2 && onsets.contains(upper.substr(next - 2, 2));
        const size_t at = next - (together ? 2 : 1);

        if (at - begin >= 2 && end - at >= 2) {
            cuts.push_back(at);
        }
    }

    return cuts;
}

std::optional<ShapedLayout> shapedLayout(const Text& text, const Room& room, const Measure& measure, const ShapeOptions& options) {
    const std::vector<Piece> pieces = piecesOf(text);

    if (pieces.empty() || room.widths.empty()) {
        return std::nullopt;
    }

    const std::optional<ShapedLayout> whole =
        largestLayout(pieces, room, measure, options.minFontSize, options.maxFontSize);
    const int size = whole ? whole->layout.fontSize : 0;

    if (size >= std::min(options.readableSize, options.maxFontSize)) {
        return whole;
    }

    const std::optional<ShapedLayout> cut =
        largestLayout(withCuts(pieces), room, measure, options.minFontSize, std::min(options.readableSize, options.maxFontSize));

    const double gain = size < options.readableSize * smallPart ? smallGain : cutGain;

    return cut && cut->layout.fontSize > size * gain ? cut : whole;
}

std::vector<int> evenSizes(const std::vector<TextSize>& sizes, int comfortable) {
    std::vector<int> fitting;
    std::vector<double> sources;

    for (const TextSize& size : sizes) {
        if (size.fitting > 0) {
            fitting.push_back(size.fitting);
            sources.push_back(size.source);
        }
    }

    if (fitting.empty()) {
        return std::vector<int>(sizes.size(), comfortable);
    }

    const double usual = std::max<double>(comfortable, median(fitting) * sizeSpread);
    const double usualSource = median(sources);
    std::vector<int> largest;

    for (const TextSize& size : sizes) {
        const double louder = usualSource > 0 ? std::clamp(size.source / usualSource, 1.0, largestShout) : 1;

        largest.push_back(static_cast<int>(std::lround(usual * louder)));
    }

    return largest;
}

}
