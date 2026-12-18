/*
 * bookpack — пакует PDF в постраничные WebP для читалки библиотеки.
 *
 * Зачем: страницы готовой книги лежат как отдельные WebP-файлы и отдаются
 * статикой с GitHub Pages / Firebase Hosting. Читалка тогда не качает 70 МБ
 * PDF и не зависит от Google Drive: страница открывается сразу.
 *
 * Запуск:
 *   g++ -O2 -std=c++17 -o bookpack pack.cpp -lwebp
 *   ./bookpack book.pdf /path/to/mypars-books/pages/<driveId> [quality=72]
 *
 * Что делает:
 *   1) рендерит PDF постранично в PPM через poppler (pdftoppm -r 144);
 *   2) каждый PPM сжимает в WebP (libwebp) — в среднем в 2 раза меньше JPEG;
 *   3) пишет index.json: { v, pages, w, h, dpi, ext }.
 *
 * Разрешение 144 dpi даёт страницу 1191×1592 px: хватает для retina-экранов
 * телефона и разворота на ноутбуке.
 */
#include <webp/encode.h>

#include <algorithm>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <string>
#include <vector>
#include <unistd.h>

namespace fs = std::filesystem;

static std::string shQuote(const std::string& s) {
    std::string out = "'";
    for (char c : s) {
        if (c == '\'') out += "'\\''";
        else out += c;
    }
    out += "'";
    return out;
}

struct Ppm {
    int w = 0, h = 0, maxv = 0;
    std::vector<uint8_t> rgb;
};

static bool readPpm(const fs::path& file, Ppm& out) {
    std::ifstream f(file, std::ios::binary);
    if (!f) return false;

    auto token = [&]() -> std::string {
        std::string t;
        char c;
        while (f.get(c)) {
            if (c == '#') {
                std::string line;
                std::getline(f, line);
                continue;
            }
            if (c == ' ' || c == '\n' || c == '\r' || c == '\t') continue;
            t += c;
            while (f.get(c)) {
                if (c == ' ' || c == '\n' || c == '\r' || c == '\t') break;
                t += c;
            }
            return t;
        }
        return t;
    };

    if (token() != "P6") return false;
    out.w = std::stoi(token());
    out.h = std::stoi(token());
    out.maxv = std::stoi(token());
    if (out.w <= 0 || out.h <= 0 || out.maxv != 255) return false;

    out.rgb.resize(static_cast<size_t>(out.w) * out.h * 3);
    f.read(reinterpret_cast<char*>(out.rgb.data()), static_cast<std::streamsize>(out.rgb.size()));
    return static_cast<size_t>(f.gcount()) == out.rgb.size();
}

static bool encodeWebp(const Ppm& img, const fs::path& dst, float quality) {
    uint8_t* encoded = nullptr;
    size_t size = WebPEncodeRGB(img.rgb.data(), img.w, img.h, img.w * 3, quality, &encoded);
    if (!size || !encoded) return false;

    std::ofstream f(dst, std::ios::binary);
    f.write(reinterpret_cast<const char*>(encoded), static_cast<std::streamsize>(size));
    WebPFree(encoded);
    return static_cast<bool>(f);
}

int main(int argc, char** argv) {
    if (argc < 3) {
        std::cerr << "usage: bookpack <book.pdf> <output-dir> [quality=72]\n";
        return 2;
    }
    const std::string pdf = argv[1];
    const fs::path outDir = argv[2];
    const float quality = argc > 3 ? std::stof(argv[3]) : 72.0f;

    const fs::path tmp = fs::temp_directory_path() / ("bookpack-" + std::to_string(::getpid()));
    fs::create_directories(tmp);
    fs::create_directories(outDir);

    const std::string cmd = "pdftoppm -r 144 -q " + shQuote(pdf) + " " + shQuote((tmp / "p").string());
    if (std::system(cmd.c_str()) != 0) {
        std::cerr << "bookpack: pdftoppm failed (poppler-utils installed?)\n";
        fs::remove_all(tmp);
        return 1;
    }

    std::vector<fs::path> pages;
    for (const auto& entry : fs::directory_iterator(tmp)) {
        if (entry.is_regular_file() && entry.path().extension() == ".ppm") pages.push_back(entry.path());
    }
    std::sort(pages.begin(), pages.end());

    int index = 0;
    int w = 0, h = 0;
    size_t totalBytes = 0;
    for (const auto& page : pages) {
        Ppm img;
        if (!readPpm(page, img)) {
            std::cerr << "bookpack: bad ppm " << page << "\n";
            fs::remove_all(tmp);
            return 1;
        }
        if (!w) { w = img.w; h = img.h; }
        char name[32];
        std::snprintf(name, sizeof(name), "%03d.webp", ++index);
        const fs::path dst = outDir / name;
        if (!encodeWebp(img, dst, quality)) {
            std::cerr << "bookpack: webp encode failed for " << page << "\n";
            fs::remove_all(tmp);
            return 1;
        }
        totalBytes += fs::file_size(dst);
    }

    fs::remove_all(tmp);

    std::ofstream manifest(outDir / "index.json");
    manifest << "{\"v\":1,\"pages\":" << index << ",\"w\":" << w << ",\"h\":" << h
             << ",\"dpi\":144,\"ext\":\"webp\"}";
    manifest.close();

    std::cout << "bookpack: " << index << " pages, " << (totalBytes / 1024 / 1024) << " MB, "
              << "avg " << (index ? totalBytes / index / 1024 : 0) << " KB/page, "
              << w << "x" << h << " -> " << outDir << "\n";
    return index > 0 ? 0 : 1;
}
