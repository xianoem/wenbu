// Folder runs letter a bubble by its shape: each line may be as wide as the bubble is at that height, a word
// is cut between syllables when whole words would make the text small, and only very large text is brought
// closer to the rest of the page.
#pragma once

#include <array>
#include <optional>
#include <vector>

#include "LetterLayout.hpp"

namespace engine {

// How wide a line centred on `centreX` may be at each row of a box.
struct Room {
    double centreX = 0;
    std::vector<double> widths;
};

// The room inside a mask, keeping `padding` from its edge. Nothing when the mask has no such pixels.
std::optional<Room> roomIn(const std::vector<uint8_t>& mask, int width, int height, double padding);

// Where an English word may be cut, as positions in it: between syllables, or before a name's honorific.
std::vector<size_t> syllableCuts(const Text& word);

struct ShapeOptions {
    int minFontSize = 12;
    int maxFontSize = 100;
    // Below this size, words are cut when that makes the text larger.
    int readableSize = 0;
};

struct ShapedLayout {
    Layout layout;
    double centreY = 0;
};

// The largest text that fits the room, or nothing when none does.
std::optional<ShapedLayout> shapedLayout(const Text& text, const Room& room, const Measure& measure, const ShapeOptions& options);

struct TextSize {
    // The size a block fits at on its own, 0 when it has none.
    int fitting = 0;
    // The size of its Japanese text.
    double source = 0;
};

// The largest size for each block, near the page's middle size. Text that was larger on the page may stay
// larger, and no block goes below `comfortable` for the others' sake.
std::vector<int> evenSizes(const std::vector<TextSize>& sizes, int comfortable);

}
